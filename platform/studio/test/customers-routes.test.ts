import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "@/lib/session-store";

// GET /api/customers: the customers' audit trail of one app or one product, read-only, as the signed-in user. It sends
// Mynt only what it was asked for (one app or one product, the customer, the environment, the days), turns the last
// day into Mynt's "before" time, and passes Mynt's refusal on in Mynt's words. A Mynt without the tools is
// "unsupported", never an empty list.

const fake = {
  session: undefined as Session | undefined,
  calls: [] as { name: string; args: Record<string, unknown> }[],
  tools: ["list_customers", "list_customer_activity", "get_customer"],
  refuse: null as string | null,
};

vi.mock("@/lib/session", () => ({
  currentSession: async () => fake.session,
  fromOwnOrigin: () => true,
  setSessionCookie: () => undefined,
}));
vi.mock("@/lib/session-store", () => ({ sessionStore: () => ({ save: async () => true, wasTouched: () => false }) }));
vi.mock("@/lib/tokens", () => ({
  connectStudio: async () => ({
    listTools: async () => ({ tools: [...fake.tools, "whoami"].map((name) => ({ name, inputSchema: { type: "object" } })) }),
    callTool: async ({ name, arguments: args }: { name: string; arguments: Record<string, unknown> }) => {
      if (name !== "whoami") fake.calls.push({ name, args });
      const ok = (data: unknown) => ({ content: [{ type: "text", text: JSON.stringify(data) }] });
      if (name === "whoami") return ok({ id: "u1", effective_roles: ["developer"] });
      if (fake.refuse) return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: fake.refuse }) }] };
      if (name === "list_customers") return ok({ shows_references: true, pseudonyms: { available: true }, total: 1, customers: [{ id: "a".repeat(40), ref: "cust_ada", environments: ["sandbox"], product_ids: [], events: 1 }] });
      if (name === "list_customer_activity") return ok({ shows_references: true, events: [{ id: "e1", kind: "session_started", label: "Session started", environment: "sandbox", actor: { type: "app_key", label: "App key" }, record: { type: "client_session", id: "s1" } }], next_cursor: null });
      return ok({ customer: { id: "a".repeat(40), ref: "cust_ada" }, events: 1, products: [], consents: [], handoffs: [], money: [], services: [], enrollments: [] });
    },
    close: async () => undefined,
  }),
}));

const { GET } = await import("@/app/api/customers/route");
const get = (q: string) => GET(new Request(`http://localhost:3000/api/customers?${q}`));

beforeEach(() => {
  fake.session = { id: "s", tokens: { access_token: "t" }, roles: ["developer"], rolesAt: Date.now() } as unknown as Session;
  fake.calls = [];
  fake.refuse = null;
  fake.tools = ["list_customers", "list_customer_activity", "get_customer"];
});

describe("GET /api/customers", () => {
  it("lists an app's customers, with the days as Mynt reads them", async () => {
    const res = await get("view=list&app_id=app-1&environment=live&from=2026-12-01&to=2026-12-07");
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.list.customers[0].ref).toBe("cust_ada");
    expect(fake.calls).toEqual([{ name: "list_customers", args: { app_id: "app-1", environment: "live", from: "2026-12-01", to: "2026-12-08", limit: 500 } }]);
  });

  it("reads one product's trail, and one customer's by pseudonym or reference", async () => {
    expect((await get("view=events&product_id=green-savings")).status).toBe(200);
    expect(fake.calls.at(-1)).toEqual({ name: "list_customer_activity", args: { product_id: "green-savings", limit: 500 } });
    expect((await get(`view=events&app_id=app-1&customer=${"a".repeat(40)}`)).status).toBe(200);
    expect(fake.calls.at(-1)!.args.customer).toBe("a".repeat(40));
    const detail = await get("view=detail&app_id=app-1&customer_ref=cust_ada");
    expect((await detail.json()).detail.ref).toBe("cust_ada");
    expect(fake.calls.at(-1)).toEqual({ name: "get_customer", args: { app_id: "app-1", customer_ref: "cust_ada" } });
  });

  it("refuses what it can't send: no scope, both scopes, a detail without a customer, a date that isn't one", async () => {
    for (const q of ["view=list", "view=list&app_id=a&product_id=green-savings", "view=detail&app_id=a", "view=list&app_id=a&from=2026-13-40", "view=other&app_id=a", "view=list&app_id=a&secret=x"]) {
      expect((await get(q)).status, q).toBe(400);
    }
    expect(fake.calls).toEqual([]);
  });

  it("passes Mynt's refusal on in its words; a Mynt without the trail is unsupported; signed out is 401", async () => {
    fake.refuse = "Only the workspace's owners and admins see the app's customers";
    const refused = await get("view=list&app_id=app-1");
    expect(refused.status).toBe(422);
    expect((await refused.json()).message).toContain("owners and admins");
    fake.tools = [];
    const old = await (await get("view=list&app_id=app-1")).json();
    expect(old.supported).toBe(false);
    fake.session = undefined;
    expect((await get("view=list&app_id=app-1")).status).toBe(401);
  });
});
