import { z } from "zod";
import { isCalendarDate } from "@/lib/compliance";
import { customerDetailFrom, customerEventsFrom, customerListFrom } from "@/lib/customers";
import { ProductId } from "@/lib/products";
import { callStudioTool, listMyntTools } from "@/lib/studio-server";
import { asDeveloper, json } from "@/lib/studio-route";

export const dynamic = "force-dynamic";

// GET: the customers' audit trail of one app (?app_id=) or one product (?product_id=), read-only, as the signed-in
// user. view=list: its customers (list_customers). view=events: what happened to them, newest first
// (list_customer_activity), for one customer with customer= (a pseudonym) or customer_ref= (the app's own reference).
// view=detail: one customer (get_customer). environment=live|sandbox, from= and to= (days, inclusive). Mynt decides
// who may read it and who sees references rather than pseudonyms; a Mynt without these tools is "unsupported".
const APP_ID = /^[A-Za-z0-9_-]{1,200}$/;
const day = z.string().refine(isCalendarDate, "a real YYYY-MM-DD date");
const Query = z
  .object({
    view: z.enum(["list", "events", "detail"]),
    app_id: z.string().regex(APP_ID).optional(),
    product_id: ProductId.optional(),
    customer: z.string().trim().min(1).max(100).optional(),
    customer_ref: z.string().trim().min(1).max(100).optional(),
    environment: z.enum(["live", "sandbox"]).optional(),
    from: day.optional(),
    to: day.optional(),
  })
  .strict()
  .refine((q) => Boolean(q.app_id) !== Boolean(q.product_id), "Name one app or one product")
  .refine((q) => q.view !== "detail" || q.customer || q.customer_ref, "Name the customer");

const LOADED = 500;
const TOOL = { list: "list_customers", events: "list_customer_activity", detail: "get_customer" } as const;
// The day after an inclusive last day: Mynt's `to` is "before this time".
const dayAfter = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);

export async function GET(req: Request) {
  const parsed = Query.safeParse(Object.fromEntries(new URL(req.url).searchParams));
  if (!parsed.success) return json({ error: "bad_request", message: parsed.error.issues[0]?.message ?? "That isn't a request the studio understands." }, 400);
  const q = parsed.data;
  return asDeveloper(`loading customers (${q.view})`, async (mynt) => {
    const tool = TOOL[q.view];
    if (!(await listMyntTools(mynt)).some((t) => t.name === tool)) return json({ supported: false, message: "The customers' audit trail comes with Mynt's next update." });
    const scope = q.app_id ? { app_id: q.app_id } : { product_id: q.product_id };
    const who = { ...(q.customer ? { customer: q.customer } : {}), ...(q.customer_ref ? { customer_ref: q.customer_ref } : {}) };
    if (q.view === "detail") {
      const detail = customerDetailFrom(await callStudioTool(mynt, tool, { ...scope, ...who }));
      return detail ? json({ detail }) : json({ error: "unreadable", message: "Mynt's answer about this customer wasn't readable." }, 502);
    }
    const filters = {
      ...(q.environment ? { environment: q.environment } : {}),
      ...(q.from ? { from: q.from } : {}),
      ...(q.to ? { to: dayAfter(q.to) } : {}),
      limit: LOADED,
    };
    if (q.view === "list") {
      const list = customerListFrom(await callStudioTool(mynt, tool, { ...scope, ...filters }));
      return list ? json({ list, limit: LOADED }) : json({ error: "unreadable", message: "Mynt's list of customers wasn't readable." }, 502);
    }
    const events = customerEventsFrom(await callStudioTool(mynt, tool, { ...scope, ...who, ...filters }));
    return events ? json({ events, limit: LOADED }) : json({ error: "unreadable", message: "Mynt's audit trail wasn't readable." }, 502);
  });
}
