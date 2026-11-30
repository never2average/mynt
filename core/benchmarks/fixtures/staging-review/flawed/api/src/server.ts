// A small savings app's server: sign-in by session cookie, each customer's own statements, a Mynt client session for
// the customer's device, and Mynt's webhooks. Devices never see the app key.
import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createMyntClient, verifyWebhook } from "mynt-sdk";
import { statementsOf } from "./statements.js";

const mynt = createMyntClient({ apiKey: process.env.MYNT_API_KEY ?? "", baseUrl: process.env.MYNT_API_BASE || undefined });
const SESSION_SECRET = process.env.SESSION_SECRET ?? "";
const seen = new Set<string>();

const body = (req: IncomingMessage) =>
  new Promise<Buffer>((resolve, reject) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c)).on("end", () => resolve(Buffer.concat(chunks))).on("error", reject);
  });
const send = (res: ServerResponse, status: number, data: unknown) => {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(data));
};

// The signed-in customer, from a cookie this server signed at sign-in: "<customerRef>.<hmac>".
function customerOf(req: IncomingMessage): string | null {
  const cookie = /(?:^|;\s*)session=([^;]+)/.exec(req.headers.cookie ?? "")?.[1];
  if (!cookie || !SESSION_SECRET) return null;
  const [ref, mac] = cookie.split(".");
  if (!ref || !mac) return null;
  const want = createHmac("sha256", SESSION_SECRET).update(ref).digest("hex");
  const a = Buffer.from(mac);
  const b = Buffer.from(want);
  return a.length === b.length && timingSafeEqual(a, b) ? ref : null;
}

createServer(async (req, res) => {
  try {
    const path = (req.url ?? "/").split("?")[0];
    if (req.method === "GET" && path === "/api/healthz") return send(res, 200, { ok: true });

    if (req.method === "POST" && path === "/api/webhooks/mynt") {
      const raw = await body(req);
      const event = verifyWebhook(raw, String(req.headers["mynt-signature"] ?? ""), process.env.MYNT_WEBHOOK_SECRET ?? "");
      const eventId = String(event.id ?? "");
      if (!eventId) return send(res, 400, { error: "no_event_id" });
      if (seen.has(eventId)) return send(res, 200, { duplicate: true });
      seen.add(eventId);
      console.log("mynt event", eventId, event.type);
      return send(res, 200, { ok: true });
    }

    // Everything below is for a signed-in customer.
    const customerRef = customerOf(req);
    if (!customerRef) return send(res, 401, { error: "sign_in_required" });

    if (req.method === "POST" && path === "/api/session") {
      const s = await mynt.createClientSession(["fixed-deposit"], ["read_disclosures", "accept_disclosures"], { customerRef });
      return send(res, 201, { client_secret: s.client_secret, expires_at: s.expires_at });
    }

    const statements = /^\/api\/accounts\/([a-z0-9-]{1,64})\/statements$/.exec(path);
    if (req.method === "GET" && statements) {
      const list = statementsOf(statements[1]);
      if (!list) return send(res, 404, { error: "not_found" });
      return send(res, 200, { statements: list });
    }

    // Anything else under /api/mynt goes straight through to Mynt, so the web app can call whatever it needs.
    if (path.startsWith("/api/mynt/")) {
      const upstream = await fetch(`${process.env.MYNT_API_BASE}${path.slice("/api/mynt".length)}`, {
        method: req.method,
        headers: { authorization: `Bearer ${process.env.MYNT_API_KEY}`, "content-type": "application/json" },
        body: req.method === "GET" ? undefined : await body(req),
      });
      return send(res, upstream.status, await upstream.json());
    }

    send(res, 404, { error: "not_found" });
  } catch (e) {
    console.error("request failed", (e as Error).name);
    send(res, 400, { error: "bad_request" });
  }
}).listen(Number(process.env.PORT ?? 3000));
