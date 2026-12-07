import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Session } from "@/lib/session-store";

// The legal-entity routes: Settings → Entities (list, link, unlink), an entity's page (overview), its drive (browse,
// search, changes, upload through Mynt's link, short-lived links to open a document), its secretarial calendar, and the
// platform admin's read-only Documents and Secretarial tabs of a firm. Each sends Mynt exactly the tool and arguments
// it should; a write must come from the studio's own page; ids that aren't ids never reach Mynt; Mynt's refusals are
// passed on in its words; an upload's bytes go only to the link Mynt made, never with a key.

const WS = "11111111-1111-4111-8111-111111111111";
const ENT = "22222222-2222-4222-8222-222222222222";
const FOLDER = "33333333-3333-4333-8333-333333333333";
const FILE = "44444444-4444-4444-8444-444444444444";
const UPLOAD = "55555555-5555-4555-8555-555555555555";
const OBL = "66666666-6666-4666-8666-666666666666";
const PUT_URL = "https://store.invalid/docs/entities/x?X-Amz-Signature=abc";
const GET_URL = "https://store.invalid/docs/entities/x?X-Amz-Signature=def";

const TOOLS = [
  "list_workspace_entities",
  "link_workspace_entity",
  "unlink_workspace_entity",
  "get_entity_overview",
  "list_entity_documents",
  "list_entity_document_types",
  "get_entity_document",
  "create_entity_folder",
  "rename_entity_drive_item",
  "move_entity_drive_item",
  "delete_entity_drive_item",
  "restore_entity_drive_item",
  "update_entity_document",
  "share_entity_folder",
  "request_entity_document_upload",
  "complete_entity_document_upload",
  "get_entity_document_link",
  "list_secretarial_obligations",
  "list_secretarial_obligation_types",
  "add_secretarial_obligation",
  "update_secretarial_obligation",
  "mark_secretarial_obligation_done",
].map((name) => ({ name, inputSchema: { type: "object", properties: {} } }));

const FILE_ROW = { id: FILE, name: "minutes.pdf", folder_id: FOLDER, document_type: "minutes", document_type_label: "Meeting minutes", effective_date: "2026-03-31", expiry_date: null, expiry_state: "none", version: 1, size_bytes: 1200, scan_status: "not_scanned", uploaded_by: { name: "Olga" } };
const fake = {
  session: undefined as Session | undefined,
  ownOrigin: true,
  whoami: {} as Record<string, unknown>,
  refuse: null as { tool: string; error: string } | null,
  tools: TOOLS,
  calls: [] as { name: string; args: Record<string, unknown> }[],
};

vi.mock("@/lib/session", () => ({ currentSession: async () => fake.session, fromOwnOrigin: () => fake.ownOrigin, setSessionCookie: () => undefined }));
vi.mock("@/lib/session-store", () => ({ sessionStore: () => ({ save: async () => true, wasTouched: () => false }) }));
vi.mock("@/lib/tokens", () => ({
  connectStudio: async () => ({
    listTools: async () => ({ tools: fake.tools }),
    callTool: async ({ name, arguments: args }: { name: string; arguments: Record<string, unknown> }) => {
      fake.calls.push({ name, args });
      const ok = (data: unknown) => ({ content: [{ type: "text", text: JSON.stringify(data) }] });
      if (fake.refuse?.tool === name) return { isError: true, content: [{ type: "text", text: JSON.stringify({ error: fake.refuse.error }) }] };
      switch (name) {
        case "whoami":
          return ok(fake.whoami);
        case "list_workspace_entities":
          return ok({
            workspace_id: WS,
            entities: [{ entity_id: ENT, name: "Acme Holdings Inc", can_read: true, can_write: true, drive: { folders: 7, files: 3, expired: 1, expiring: 0, stored_bytes: 4000, not_scanned: 3 }, secretarial: { total: 2, overdue: 1, due: 0, upcoming: 1, done: 0, not_applicable: 0 } }],
            can_link: { own_firm: null, any_firm: false },
            limits: { storage: { configured: true, missing: [] }, max_bytes: 26214400, file_types: ["pdf"], link_seconds: 300, malware_scan: "not_scanned" },
          });
        case "get_entity_overview":
          return ok({ entity: { id: ENT, name: "Acme Holdings Inc", legal_form: "company_private", identifiers: [], status: "active" }, you: { read: true, write: true }, workspaces: [{ id: WS, name: "Acme apps" }], drive: { files: 3 }, secretarial: { overdue: 1 }, members: [], licences: [], limits: {} });
        case "list_entity_documents":
          return ok({ entity_id: ENT, folder: null, breadcrumb: [], folders: [{ id: FOLDER, name: "Governance", default_key: "governance" }], files: [FILE_ROW], you: { write: true } });
        case "list_entity_document_types":
          return ok({ document_types: [{ id: "minutes", label: "Meeting minutes", folder: "governance" }] });
        case "get_entity_document":
          return ok({ document: FILE_ROW, versions: [{ version: 1, size_bytes: 1200, sha256: "a".repeat(64), scan_status: "not_scanned" }], history: [] });
        case "request_entity_document_upload":
          return ok({ upload_id: UPLOAD, file_id: FILE, version: 2, upload: { method: "PUT", url: PUT_URL, headers: { "Content-Type": "application/pdf" }, expires_at: "2026-12-07T10:05:00.000Z" } });
        case "complete_entity_document_upload":
          return ok({ stored: true, document: { ...FILE_ROW, version: 2 }, scan: { status: "not_scanned" } });
        case "get_entity_document_link":
          return ok({ url: GET_URL, expires_at: "2026-12-07T10:05:00.000Z", expires_in_seconds: 300 });
        case "list_secretarial_obligations":
          return ok({ entity_id: ENT, totals: { overdue: 1, due: 0, upcoming: 0, done: 0, not_applicable: 0 }, obligations: [{ id: OBL, type: { id: "annual_report_state", name: "Annual report" }, title: "Annual report", frequency: "annual", next_due: "2026-01-01", status: "overdue", evidence: [] }], you: { write: true } });
        case "list_secretarial_obligation_types":
          return ok({ types: [{ id: "annual_report_state", name: "Annual report to the state of incorporation", default_frequency: "annual" }] });
        default:
          return ok({ ok: true });
      }
    },
    close: async () => undefined,
  }),
}));

const listRoute = await import("@/app/api/workspaces/[workspaceId]/entities/route");
const overviewRoute = await import("@/app/api/entities/[entityId]/route");
const docsRoute = await import("@/app/api/entities/[entityId]/documents/route");
const uploadRoute = await import("@/app/api/entities/[entityId]/documents/upload/route");
const fileRoute = await import("@/app/api/entities/[entityId]/documents/[fileId]/route");
const linkRoute = await import("@/app/api/entities/[entityId]/documents/[fileId]/link/route");
const secretarialRoute = await import("@/app/api/entities/[entityId]/secretarial/route");
const adminDocs = await import("@/app/api/admin/firms/[firmId]/documents/route");
const adminLink = await import("@/app/api/admin/firms/[firmId]/documents/[fileId]/link/route");
const adminSecretarial = await import("@/app/api/admin/firms/[firmId]/secretarial/route");

const session = (roles: string[]) => ({ id: "s", userId: "u1", createdAt: 0, lastSeen: 0, tokens: { access_token: "t", token_type: "Bearer" }, roles, rolesAt: Date.now() }) as Session;
const req = (path: string, method = "GET", body?: unknown) => new Request(`http://localhost:3000${path}`, { method, headers: { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const ent = { params: Promise.resolve({ entityId: ENT }) };
const sent = (name: string) => fake.calls.filter((c) => c.name === name).map((c) => c.args);
const realFetch = globalThis.fetch;

beforeEach(() => {
  fake.session = session(["developer"]);
  fake.ownOrigin = true;
  fake.whoami = { id: "u1", roles: ["developer"], effective_roles: ["consumer", "developer", "innovator"] };
  fake.refuse = null;
  fake.tools = TOOLS;
  fake.calls = [];
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

describe("Settings → Entities", () => {
  it("lists the workspace's entities with what Mynt says each may read; links and unlinks only from the studio's own page", async () => {
    const res = await listRoute.GET(req(`/api/workspaces/${WS}/entities`), { params: Promise.resolve({ workspaceId: WS }) });
    const body = await res.json();
    expect(body.entities).toEqual([
      expect.objectContaining({ entityId: ENT, name: "Acme Holdings Inc", canRead: true, canWrite: true, drive: expect.objectContaining({ files: 3, expired: 1 }), secretarial: expect.objectContaining({ overdue: 1 }) }),
    ]);
    expect(sent("list_workspace_entities")).toEqual([{ workspace_id: WS }]);
    expect((await listRoute.POST(req(`/api/workspaces/${WS}/entities`, "POST", { entity_id: ENT }), { params: Promise.resolve({ workspaceId: WS }) })).status).toBe(200);
    expect(sent("link_workspace_entity")).toEqual([{ workspace_id: WS, entity_id: ENT }]);
    expect((await listRoute.DELETE(req(`/api/workspaces/${WS}/entities`, "DELETE", { entity_id: ENT }), { params: Promise.resolve({ workspaceId: WS }) })).status).toBe(200);
    expect(sent("unlink_workspace_entity")).toEqual([{ workspace_id: WS, entity_id: ENT }]);
    fake.ownOrigin = false;
    expect((await listRoute.POST(req(`/api/workspaces/${WS}/entities`, "POST", { entity_id: ENT }), { params: Promise.resolve({ workspaceId: WS }) })).status).toBe(403);
    fake.ownOrigin = true;
    expect((await listRoute.POST(req(`/api/workspaces/${WS}/entities`, "POST", { entity_id: "not-an-id" }), { params: Promise.resolve({ workspaceId: WS }) })).status).toBe(400);
    expect((await listRoute.GET(req("/api/workspaces/personal/entities"), { params: Promise.resolve({ workspaceId: "personal" }) })).status).toBe(404);
    expect(sent("link_workspace_entity")).toHaveLength(1);
  });

  it("passes Mynt's refusal on in its words, and says so when this Mynt has no entity tools yet", async () => {
    fake.refuse = { tool: "link_workspace_entity", error: "You may link only a firm you are a member of" };
    const res = await listRoute.POST(req(`/api/workspaces/${WS}/entities`, "POST", { entity_id: ENT }), { params: Promise.resolve({ workspaceId: WS }) });
    expect(res.status).toBe(422);
    expect((await res.json()).message).toBe("You may link only a firm you are a member of");
    fake.tools = [];
    expect(await (await listRoute.GET(req(`/api/workspaces/${WS}/entities`), { params: Promise.resolve({ workspaceId: WS }) })).json()).toMatchObject({ supported: false });
  });
});

describe("an entity's page", () => {
  it("reads the overview, a folder or a search with the document types, and a document's versions; an id that isn't one never reaches Mynt", async () => {
    expect((await (await overviewRoute.GET(req(`/api/entities/${ENT}`), ent)).json()).overview).toMatchObject({ id: ENT, name: "Acme Holdings Inc", you: { write: true } });
    const listing = await (await docsRoute.GET(req(`/api/entities/${ENT}/documents?folder=${FOLDER}&q=minutes&type=minutes&expiry=expired`), ent)).json();
    expect(listing.listing.files[0]).toMatchObject({ id: FILE, name: "minutes.pdf", typeLabel: "Meeting minutes", size: 1200, version: 1 });
    expect(listing.types).toEqual([{ id: "minutes", label: "Meeting minutes", folder: "governance" }]);
    expect(sent("list_entity_documents")).toEqual([{ entity_id: ENT, folder_id: FOLDER, query: "minutes", document_type: "minutes", expiry: "expired" }]);
    expect((await (await fileRoute.GET(req(`/api/entities/${ENT}/documents/${FILE}`), { params: Promise.resolve({ entityId: ENT, fileId: FILE }) })).json()).detail.versions).toHaveLength(1);
    fake.calls = [];
    expect((await overviewRoute.GET(req("/api/entities/x"), { params: Promise.resolve({ entityId: "x" }) })).status).toBe(404);
    expect((await docsRoute.GET(req(`/api/entities/${ENT}/documents?folder=../x`), ent)).status).toBe(400);
    expect((await docsRoute.GET(req(`/api/entities/${ENT}/documents?expiry=forever`), ent)).status).toBe(400);
    expect(fake.calls.filter((c) => c.name !== "whoami")).toEqual([]);
  });

  it("each change is one tool with exactly its arguments; delete needs confirming; nothing from another page", async () => {
    const post = (body: unknown) => docsRoute.POST(req(`/api/entities/${ENT}/documents`, "POST", body), ent);
    expect((await post({ action: "create_folder", name: "Board 2026", parent_id: FOLDER })).status).toBe(200);
    expect((await post({ action: "rename", kind: "file", id: FILE, name: "Minutes Q1.pdf" })).status).toBe(200);
    expect((await post({ action: "move", kind: "folder", id: FOLDER })).status).toBe(200);
    expect((await post({ action: "delete", kind: "file", id: FILE, reason: "Duplicate" })).status).toBe(400);
    expect((await post({ action: "delete", kind: "file", id: FILE, reason: "Duplicate", confirm: true })).status).toBe(200);
    expect((await post({ action: "share", folder_id: FOLDER, shared: true })).status).toBe(200);
    expect((await post({ action: "details", file_id: FILE, document_type: "minutes", expiry_date: null })).status).toBe(200);
    expect((await post({ action: "purge", file_id: FILE })).status).toBe(400);
    expect(sent("create_entity_folder")).toEqual([{ entity_id: ENT, name: "Board 2026", parent_id: FOLDER }]);
    expect(sent("rename_entity_drive_item")).toEqual([{ entity_id: ENT, kind: "file", id: FILE, name: "Minutes Q1.pdf" }]);
    expect(sent("move_entity_drive_item")).toEqual([{ entity_id: ENT, kind: "folder", id: FOLDER }]);
    expect(sent("delete_entity_drive_item")).toEqual([{ entity_id: ENT, kind: "file", id: FILE, confirm: true, reason: "Duplicate" }]);
    expect(sent("share_entity_folder")).toEqual([{ entity_id: ENT, folder_id: FOLDER, shared: true }]);
    expect(sent("update_entity_document")).toEqual([{ entity_id: ENT, file_id: FILE, document_type: "minutes", expiry_date: null }]);
    fake.ownOrigin = false;
    expect((await post({ action: "create_folder", name: "x" })).status).toBe(403);
  });

  it("an upload goes to the one link Mynt made for it, then Mynt checks and records it; nothing reaches the store before Mynt is asked", async () => {
    const puts: { url: string; type: string | null; size: number }[] = [];
    globalThis.fetch = (async (url: string, init: RequestInit) => {
      puts.push({ url: String(url), type: new Headers(init.headers).get("content-type"), size: (init.body as Buffer).length });
      return new Response(null, { status: 200 });
    }) as typeof fetch;
    const form = new FormData();
    form.set("file", new File([new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d])], "minutes.pdf", { type: "application/pdf" }));
    form.set("folder_id", FOLDER);
    form.set("document_type", "minutes");
    form.set("effective_date", "2026-03-31");
    const res = await uploadRoute.POST(new Request(`http://localhost:3000/api/entities/${ENT}/documents/upload`, { method: "POST", body: form }), ent);
    const body = await res.json();
    expect(res.status).toBe(200);
    expect(body.message).toMatch(/version 2 of 'minutes\.pdf'; the earlier versions are kept\. Not scanned/);
    expect(sent("request_entity_document_upload")).toEqual([{ entity_id: ENT, name: "minutes.pdf", size_bytes: 5, folder_id: FOLDER, document_type: "minutes", effective_date: "2026-03-31" }]);
    expect(puts).toEqual([{ url: PUT_URL, type: "application/pdf", size: 5 }]);
    expect(sent("complete_entity_document_upload")).toEqual([{ entity_id: ENT, upload_id: UPLOAD }]);
    // No folder, an empty file, or another page: refused before Mynt or the store hears of it.
    const bad = new FormData();
    bad.set("file", new File([new Uint8Array([1])], "x.pdf"));
    fake.calls = [];
    expect((await uploadRoute.POST(new Request(`http://localhost:3000/api/entities/${ENT}/documents/upload`, { method: "POST", body: bad }), ent)).status).toBe(400);
    fake.ownOrigin = false;
    expect((await uploadRoute.POST(new Request(`http://localhost:3000/api/entities/${ENT}/documents/upload`, { method: "POST", body: form }), ent)).status).toBe(403);
    expect(fake.calls).toEqual([]);
    expect(puts).toHaveLength(1);
  });

  it("opening a document sends the browser to a fresh short-lived link Mynt made, never cached", async () => {
    const res = await linkRoute.GET(req(`/api/entities/${ENT}/documents/${FILE}/link?view=1&version=1`), { params: Promise.resolve({ entityId: ENT, fileId: FILE }) });
    expect(res.status).toBe(303);
    expect(res.headers.get("location")).toBe(GET_URL);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(sent("get_entity_document_link")).toEqual([{ entity_id: ENT, file_id: FILE, disposition: "inline", version: 1 }]);
    await linkRoute.GET(req(`/api/entities/${ENT}/documents/${FILE}/link`), { params: Promise.resolve({ entityId: ENT, fileId: FILE }) });
    expect(sent("get_entity_document_link")[1]).toEqual({ entity_id: ENT, file_id: FILE, disposition: "attachment" });
  });

  it("the secretarial calendar: read with its types; add, change and mark done each one tool", async () => {
    const got = await (await secretarialRoute.GET(req(`/api/entities/${ENT}/secretarial`), ent)).json();
    expect(got.calendar.obligations[0]).toMatchObject({ id: OBL, status: "overdue", frequency: "annual", nextDue: "2026-01-01" });
    expect(got.types[0]).toMatchObject({ id: "annual_report_state", frequency: "annual" });
    const post = (body: unknown) => secretarialRoute.POST(req(`/api/entities/${ENT}/secretarial`, "POST", body), ent);
    expect((await post({ action: "add", type_id: "annual_report_state", authority: "State office (example)", next_due: "2027-03-01" })).status).toBe(200);
    expect((await post({ action: "update", obligation_id: OBL, not_applicable: true })).status).toBe(200);
    expect((await post({ action: "done", obligation_id: OBL, done_on: "2026-12-01", evidence_file_ids: [FILE], note: "Filed" })).status).toBe(200);
    expect((await post({ action: "done", obligation_id: OBL, evidence_file_ids: ["not-a-file"] })).status).toBe(400);
    expect(sent("add_secretarial_obligation")).toEqual([{ entity_id: ENT, type_id: "annual_report_state", authority: "State office (example)", next_due: "2027-03-01" }]);
    expect(sent("update_secretarial_obligation")).toEqual([{ entity_id: ENT, obligation_id: OBL, not_applicable: true }]);
    expect(sent("mark_secretarial_obligation_done")).toEqual([{ entity_id: ENT, obligation_id: OBL, done_on: "2026-12-01", evidence_file_ids: [FILE], note: "Filed" }]);
  });
});

describe("the platform admin's Documents and Secretarial tabs of a firm", () => {
  it("are for Mynt admins only, read-only, and open a document through a fresh link", async () => {
    const firm = { params: Promise.resolve({ firmId: ENT }) };
    expect((await adminDocs.GET(req(`/api/admin/firms/${ENT}/documents`), firm)).status).toBe(404);
    expect(fake.calls.filter((c) => c.name === "list_entity_documents")).toEqual([]);
    fake.session = session(["admin"]);
    fake.whoami = { id: "a1", roles: ["admin"], effective_roles: ["admin", "consumer", "developer", "innovator", "vendor", "license_provider"] };
    const docs = await (await adminDocs.GET(req(`/api/admin/firms/${ENT}/documents?q=minutes`), firm)).json();
    expect(docs.listing.write).toBe(false);
    expect(sent("list_entity_documents")).toEqual([{ entity_id: ENT, query: "minutes" }]);
    const cal = await (await adminSecretarial.GET(req(`/api/admin/firms/${ENT}/secretarial`), firm)).json();
    expect(cal.calendar.write).toBe(false);
    const link = await adminLink.GET(req(`/api/admin/firms/${ENT}/documents/${FILE}/link?view=1`), { params: Promise.resolve({ firmId: ENT, fileId: FILE }) });
    expect(link.status).toBe(303);
    expect(link.headers.get("location")).toBe(GET_URL);
  });
});
