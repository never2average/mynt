import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "@/lib/session-store";

// My services' routes (app/api/vendor/*): each serves only an account with the vendor role (403 before anything reaches
// Mynt's vendor tools), a write must come from the studio's own page and name a service of the caller's own firm (404
// otherwise, and nothing is sent), and each sends Mynt exactly the tool and arguments it should. The access route says
// whether the sidebar shows My services: the vendor role as granted, never the one an admin only implies.

const OFF = "55555555-5555-4555-8555-555555555555";
const OTHER = "66666666-6666-4666-8666-666666666666";
const FIRM = "33333333-3333-4333-8333-333333333333";

const props = (...names: string[]) => ({ type: "object", properties: Object.fromEntries(names.map((n) => [n, {}])) });
const TOOLS = [
  { name: "get_vendor_onboarding", inputSchema: props("offering_id") },
  { name: "list_my_offerings", inputSchema: props() },
  { name: "list_my_subscribers", inputSchema: props("offering_id", "days") },
  { name: "list_service_types", inputSchema: props("region") },
  { name: "get_my_entity", inputSchema: props() },
  { name: "create_vendor_offering", inputSchema: props("region", "service_type") },
  { name: "update_vendor_offering", inputSchema: props("offering_id", "listed", "standard_terms") },
  { name: "run_conformance", inputSchema: props("offering_id", "test_credential") },
  { name: "run_practice_conformance", inputSchema: props("offering_id") },
];
const PRACTICE = {
  run_id: "p1",
  kind: "practice",
  passed: true,
  counts_as_conformance: false,
  status: "draft",
  cases: [
    { case: "fixture_1", passed: true, http_status: 200, latency_ms: 3, problems: [] },
    { case: "bad_signature_refused", passed: true, http_status: 401, latency_ms: 1, problems: [] },
  ],
  reference: {
    service_type: "identity_verification",
    sends: { method: "POST", url: "<your test_base_url>/v1/identity_verification", signature: "Mynt-Signature: t=<unix seconds>,v1=<hex>", marker: "mynt_practice", input_schema: { type: "object" }, params_schema: null },
    expects: { answer: "200 within 10 s", output_schema: { type: "object" } },
    signing_secret: "<redacted>",
    transcript: [{ case: "fixture_1", expected: "200 ok", request: { method: "POST", path: "/v1/identity_verification", headers: { "Mynt-Signature": "t=1,v1=<redacted>" }, body: { request_id: "q1", environment: "test" } }, response: { http_status: 200, body: { request_id: "q1", status: "ok", output: { result: "match" }, error: null } } }],
  },
} as Record<string, unknown>;
let practiceReply: Record<string, unknown> = PRACTICE;
// A Mynt that lets a service's builders test it (list_my_services names each service's offering).
const SERVICE_OFF = "77777777-7777-4777-8777-777777777777";
let builderTools = false;
const fake = {
  session: undefined as Session | undefined,
  ownOrigin: true,
  whoami: { id: "v1", roles: ["vendor"], effective_roles: ["vendor"] } as Record<string, unknown>,
  calls: [] as { name: string; args: Record<string, unknown> }[],
};

vi.mock("@/lib/session", () => ({
  currentSession: async () => fake.session,
  fromOwnOrigin: () => fake.ownOrigin,
  setSessionCookie: () => undefined,
}));
vi.mock("@/lib/session-store", () => ({ sessionStore: () => ({ save: async () => true, wasTouched: () => false }) }));
vi.mock("@/lib/tokens", () => ({
  connectStudio: async () => ({
    listTools: async () => ({ tools: builderTools ? [...TOOLS, { name: "list_my_services", inputSchema: props("workspace_id") }] : TOOLS }),
    callTool: async ({ name, arguments: args }: { name: string; arguments: Record<string, unknown> }) => {
      fake.calls.push({ name, args });
      const ok = (data: unknown) => ({ content: [{ type: "text", text: JSON.stringify(data) }] });
      switch (name) {
        case "whoami":
          return ok(fake.whoami);
        case "get_vendor_onboarding":
          return ok({
            entity: { id: FIRM, name: "KYC Works", status: "active" },
            firm_steps: [{ key: "firm_registered", title: "Your firm is registered with Mynt", status: "done", detail: "KYC Works is registered.", tool: "register_firm", by: "admin", informational: false, facts: {} }],
            offerings: [],
            progress: { done: 1, total: 1, next: null, complete: true },
            ...(args.offering_id ? { history: [{ offering_id: args.offering_id, conformance_runs: [{ run_id: "r1", passed: true, at: "2026-11-20T00:00:00Z", run_by: "Vera", failures: [] }], terms_versions: [] }] } : {}),
          });
        case "list_my_offerings":
          return ok([{ id: OFF, name: "KYC Works ID", region: "US", service_type: "identity_verification", status: "draft", test_base_url: "https://test.example.com", price: { amount: 1, currency: "USD" }, licence_ids: [], subscribers: 0 }]);
        case "list_my_subscribers":
          return ok([]);
        case "list_my_services":
          return ok([{ id: "svc-1", name: "Swift ID", offering_id: SERVICE_OFF }]);
        case "list_service_types":
          return ok([{ region: "US", key: "identity_verification", name: "Identity verification", category: "identity", vendor_licences: [] }]);
        case "get_my_entity":
          return ok({ id: FIRM, licenses: [] });
        case "create_vendor_offering":
          return ok({ id: OFF, status: "draft", conformance_signing_secret: "mvs_shown_once" });
        case "update_vendor_offering":
          return ok({ id: OFF, status: "draft", terms: args.standard_terms ? { version: 2 } : null });
        case "run_practice_conformance":
          return ok(practiceReply);
        case "run_conformance":
          return ok({ run_id: "r2", passed: false, status: "draft", cases: [{ case: "fixture_1", passed: false, problems: ["timeout"] }, { case: "bad_signature_refused", passed: true, problems: [] }] });
        default:
          return ok({});
      }
    },
    close: async () => undefined,
  }),
}));

const home = await import("@/app/api/vendor/route");
const create = await import("@/app/api/vendor/offerings/route");
const one = await import("@/app/api/vendor/offerings/[offeringId]/route");
const terms = await import("@/app/api/vendor/offerings/[offeringId]/terms/route");
const conformance = await import("@/app/api/vendor/offerings/[offeringId]/conformance/route");
const practice = await import("@/app/api/vendor/offerings/[offeringId]/practice/route");
const listing = await import("@/app/api/vendor/offerings/[offeringId]/listing/route");
const access = await import("@/app/api/liquidity/access/route");

const post = (path: string, body: unknown) => new Request(`http://localhost:3000${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const params = (offeringId: string) => ({ params: Promise.resolve({ offeringId }) });
const session = (roles: string[]) => ({ id: "s", userId: "v1", createdAt: 0, lastSeen: 0, tokens: { access_token: "t", token_type: "Bearer" }, roles, rolesAt: Date.now() }) as Session;
const writes = () => fake.calls.filter((c) => ["create_vendor_offering", "update_vendor_offering", "run_conformance", "run_practice_conformance"].includes(c.name));
const TERMS = { document_url: "https://example.com/terms.pdf", document_sha256: "a".repeat(64), summary: "Our standard terms.", pricing_summary: "$1 per check", scopes: ["technology"] };

beforeEach(() => {
  fake.session = session(["vendor"]);
  fake.ownOrigin = true;
  fake.whoami = { id: "v1", roles: ["vendor"], effective_roles: ["vendor"] };
  fake.calls = [];
  practiceReply = PRACTICE;
  builderTools = false;
});

describe("My services' routes, for a service provider", () => {
  it("GET: the checklist, the firm's services, the service types and its licences", async () => {
    const res = await home.GET();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.onboarding.entity.name).toBe("KYC Works");
    expect(body.onboarding.firmSteps[0].status).toBe("done");
    expect(body.offerings.map((o: { id: string }) => o.id)).toEqual([OFF]);
    expect(body.serviceTypes[0].key).toBe("identity_verification");
    expect(fake.calls.find((c) => c.name === "get_vendor_onboarding")?.args).toEqual({});
  });

  it("a service's details: its history and subscribers; another firm's service is not found", async () => {
    const res = await one.GET(new Request(`http://localhost:3000/api/vendor/offerings/${OFF}`), params(OFF));
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.runs.map((r: { runId: string }) => r.runId)).toEqual(["r1"]);
    expect(body.subscribers).toEqual([]);
    expect(fake.calls.find((c) => c.name === "get_vendor_onboarding")?.args).toEqual({ offering_id: OFF });
    expect(fake.calls.find((c) => c.name === "list_my_subscribers")?.args).toEqual({ offering_id: OFF });
    expect((await one.GET(new Request("http://localhost:3000/x"), params(OTHER))).status).toBe(404);
  });

  it("Create service → create_vendor_offering, with the signing secret passed back once", async () => {
    const res = await create.POST(post("/api/vendor/offerings", { region: "US", service_type: "identity_verification", name: "KYC Works ID", test_base_url: "https://test.example.com", price: { amount: 1, currency: "USD" }, licence_ids: [] }));
    expect(res.status).toBe(200);
    expect((await res.json()).signing_secret).toBe("mvs_shown_once");
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(writes()).toEqual([{ name: "create_vendor_offering", args: { region: "US", service_type: "identity_verification", name: "KYC Works ID", test_base_url: "https://test.example.com", price: { amount: 1, currency: "USD" }, licence_ids: [] } }]);
  });

  it("Edit service, Set standard terms, Run conformance and List service → update_vendor_offering / run_conformance on the firm's own service", async () => {
    expect((await one.POST(post(`/api/vendor/offerings/${OFF}`, { name: "Renamed" }), params(OFF))).status).toBe(200);
    const t = await terms.POST(post(`/api/vendor/offerings/${OFF}/terms`, { standard_terms: TERMS }), params(OFF));
    expect((await t.json()).message).toMatch(/^Saved as version 2\. .*keep the version they accepted/);
    const c = await (await conformance.POST(post(`/api/vendor/offerings/${OFF}/conformance`, { test_credential: "cred" }), params(OFF))).json();
    expect(c).toMatchObject({ passed: false, cases: 2, failures: [{ case: "fixture_1", problems: ["timeout"] }] });
    expect(JSON.stringify(c)).not.toContain("cred\"");
    expect((await listing.POST(post(`/api/vendor/offerings/${OFF}/listing`, { listed: true }), params(OFF))).status).toBe(200);
    expect(writes()).toEqual([
      { name: "update_vendor_offering", args: { offering_id: OFF, name: "Renamed" } },
      { name: "update_vendor_offering", args: { offering_id: OFF, standard_terms: TERMS } },
      { name: "run_conformance", args: { offering_id: OFF, test_credential: "cred" } },
      { name: "update_vendor_offering", args: { offering_id: OFF, listed: true } },
    ]);
  });

  it("Run practice test → run_practice_conformance on the firm's own service: each case, the transcript, and never conformance", async () => {
    const res = await practice.POST(post(`/api/vendor/offerings/${OFF}/practice`, {}), params(OFF));
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body).toMatchObject({ ok: true, practice: true, passed: true, status: "draft" });
    expect(body.message).toBe("Practice run passed — now point Mynt at your own test endpoint and run the real test.");
    expect(body.cases).toEqual([
      { case: "fixture_1", passed: true, httpStatus: 200, problems: [] },
      { case: "bad_signature_refused", passed: true, httpStatus: 401, problems: [] },
    ]);
    expect(body.reference.sendsTo).toBe("POST <your test_base_url>/v1/identity_verification");
    expect(body.reference.transcript[0].request.headers["Mynt-Signature"]).toBe("t=1,v1=<redacted>");
    expect(body.reference.transcript[0].response).toEqual({ httpStatus: 200, body: { request_id: "q1", status: "ok", output: { result: "match" }, error: null } });
    expect(JSON.stringify(body)).not.toContain("signing_secret");
    expect(writes()).toEqual([{ name: "run_practice_conformance", args: { offering_id: OFF } }]);
    // The real test is a different tool on a different route: a practice run never calls it.
    expect(fake.calls.some((c) => c.name === "run_conformance" || c.name === "update_vendor_offering")).toBe(false);

    // A reply that isn't marked as practice is never shown as a pass; one carrying a secret loses its transcript.
    practiceReply = { ...PRACTICE, kind: undefined };
    expect((await (await practice.POST(post(`/api/vendor/offerings/${OFF}/practice`, {}), params(OFF))).json()).passed).toBe(false);
    practiceReply = { ...PRACTICE, reference: { ...(PRACTICE.reference as object), transcript: [{ case: "fixture_1", request: { headers: { leak: `mvs_${"a".repeat(43)}` } }, response: {} }] } };
    const leaked = await (await practice.POST(post(`/api/vendor/offerings/${OFF}/practice`, {}), params(OFF))).json();
    expect(leaked.reference).toBeNull();
    expect(JSON.stringify(leaked)).not.toContain("mvs_");

    // It takes nothing but the service: no credential, no flags; and only the firm's own service, from the studio's page.
    fake.calls = [];
    expect((await practice.POST(post(`/api/vendor/offerings/${OFF}/practice`, { test_credential: "cred" }), params(OFF))).status).toBe(400);
    expect((await practice.POST(post(`/api/vendor/offerings/${OTHER}/practice`, {}), params(OTHER))).status).toBe(404);
    fake.ownOrigin = false;
    expect((await practice.POST(post(`/api/vendor/offerings/${OFF}/practice`, {}), params(OFF))).status).toBe(403);
    fake.ownOrigin = true;
    fake.session = session(["consumer", "developer", "innovator"]);
    expect((await practice.POST(post(`/api/vendor/offerings/${OFF}/practice`, {}), params(OFF))).status).toBe(403);
    expect(writes()).toEqual([]);
  });

  it("a service's details carry its practice runs apart from its conformance runs", async () => {
    const body = await (await one.GET(new Request(`http://localhost:3000/api/vendor/offerings/${OFF}`), params(OFF))).json();
    expect(body.runs.map((r: { runId: string }) => r.runId)).toEqual(["r1"]);
    expect(body.practiceRuns).toEqual([]);
  });

  it("refuses, before anything is written: another firm's service, another origin, a bad body, terms without a SHA-256", async () => {
    expect((await listing.POST(post(`/api/vendor/offerings/${OTHER}/listing`, { listed: true }), params(OTHER))).status).toBe(404);
    expect((await listing.POST(post("/api/vendor/offerings/x/listing", { listed: true }), params("not-a-uuid"))).status).toBe(404);
    expect((await one.POST(post(`/api/vendor/offerings/${OFF}`, { name: "x", listed: true }), params(OFF))).status).toBe(400); // listing has its own route
    expect((await one.POST(post(`/api/vendor/offerings/${OFF}`, { test_base_url: "http://test.example.com" }), params(OFF))).status).toBe(400);
    expect((await terms.POST(post(`/api/vendor/offerings/${OFF}/terms`, { standard_terms: { ...TERMS, document_sha256: "nope" } }), params(OFF))).status).toBe(400);
    expect((await terms.POST(post(`/api/vendor/offerings/${OFF}/terms`, { standard_terms: { ...TERMS, document_url: "http://example.com/t.pdf" } }), params(OFF))).status).toBe(400);
    expect((await terms.POST(post(`/api/vendor/offerings/${OFF}/terms`, { standard_terms: { ...TERMS, scopes: [] } }), params(OFF))).status).toBe(400); // a scope is required
    fake.ownOrigin = false;
    expect((await create.POST(post("/api/vendor/offerings", { region: "US" }))).status).toBe(403);
    expect((await terms.POST(post(`/api/vendor/offerings/${OFF}/terms`, { standard_terms: TERMS }), params(OFF))).status).toBe(403);
    expect(writes()).toEqual([]);
  });

  it("serves only accounts with the vendor role: a developer is refused before Mynt's vendor tools are called", async () => {
    fake.session = session(["consumer", "developer", "innovator"]);
    const res = await home.GET();
    expect(res.status).toBe(403);
    expect((await res.json()).error).toBe("not_vendor");
    expect((await listing.POST(post(`/api/vendor/offerings/${OFF}/listing`, { listed: true }), params(OFF))).status).toBe(403);
    expect(fake.calls.filter((c) => c.name !== "whoami")).toEqual([]);
  });

  it("the access route: My services for the vendor role as granted, never one an admin only implies", async () => {
    expect((await (await access.GET()).json()).vendor).toBe(true);
    fake.session = session(["consumer", "developer", "innovator"]);
    expect((await (await access.GET()).json()).vendor).toBe(false);
    fake.session = session(["consumer", "developer", "innovator", "vendor", "license_provider", "admin"]);
    fake.whoami = { id: "a1", roles: ["admin"], effective_roles: ["consumer", "developer", "innovator", "vendor", "license_provider", "admin"] };
    expect((await (await access.GET()).json()).vendor).toBe(false);
    fake.whoami = { id: "a1", roles: ["admin", "vendor"], effective_roles: ["consumer", "developer", "innovator", "vendor", "license_provider", "admin"] };
    expect((await (await access.GET()).json()).vendor).toBe(true);
  });
});

describe("Mynt's tests, for a service's builders", () => {
  it("services work like apps until they are listed: a builder with no vendor role runs practice and conformance on their own service, and nothing else", async () => {
    builderTools = true;
    fake.session = session(["consumer", "developer", "innovator"]);
    fake.whoami = { id: "v1", roles: ["developer"], effective_roles: ["consumer", "developer", "innovator"] };
    expect((await practice.POST(post(`/api/vendor/offerings/${SERVICE_OFF}/practice`, {}), params(SERVICE_OFF))).status).toBe(200);
    expect((await conformance.POST(post(`/api/vendor/offerings/${SERVICE_OFF}/conformance`, {}), params(SERVICE_OFF))).status).toBe(200);
    expect(writes().map((c) => [c.name, c.args.offering_id])).toEqual([
      ["run_practice_conformance", SERVICE_OFF],
      ["run_conformance", SERVICE_OFF],
    ]);
    // Another offering isn't theirs; terms and listing stay the firm's (the vendor role).
    expect((await practice.POST(post(`/api/vendor/offerings/${OFF}/practice`, {}), params(OFF))).status).toBe(404);
    expect((await terms.POST(post(`/api/vendor/offerings/${SERVICE_OFF}/terms`, { standard_terms: TERMS }), params(SERVICE_OFF))).status).toBe(403);
    expect((await listing.POST(post(`/api/vendor/offerings/${SERVICE_OFF}/listing`, { listed: true }), params(SERVICE_OFF))).status).toBe(403);
    expect(writes()).toHaveLength(2);
  });

  it("an admin is treated as a vendor, as Mynt does", async () => {
    fake.session = session(["admin"]);
    fake.whoami = { id: "v1", roles: ["admin"], effective_roles: ["consumer", "developer", "innovator", "vendor", "license_provider", "admin"] };
    expect((await conformance.POST(post(`/api/vendor/offerings/${OFF}/conformance`, {}), params(OFF))).status).toBe(200);
  });
});
