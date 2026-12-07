// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { rowMenuItems } from "./row-menu";
import { choose, field, fieldError, fill, stubBrowser, submitDrawer } from "./drawer-helpers";

// Settings → Entities and an entity's page: the table of linked entities (row actions in a ⋯ menu, Link entity as the
// labelled call to action), the entity's metadata card and its four tabs, the drive browser (breadcrumb, folders then
// documents, search, filters, Upload with drag and drop, sheets for each change, "Not measured" never 0), the
// secretarial calendar (status in words, Add obligation, Mark done with evidence) and the platform admin's read-only tabs.

vi.mock("next/navigation", () => ({
  usePathname: () => "/settings",
  useRouter: () => ({ push: () => undefined, replace: () => undefined, prefetch: () => undefined, back: () => undefined }),
}));

const { EntitiesTab, EntityPageView, SecretarialTable, ObligationSheet } = await import("@/components/entities-view");
const { DriveBrowser, DriveSheet, listingUrl, TOP } = await import("@/components/entity-drive");
const { FirmSecretarialTab } = await import("@/components/firm-entity-tabs");
const lib = await import("@/lib/entities");

beforeAll(() => {
  stubBrowser();
  window.matchMedia ??= ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false })) as unknown as typeof window.matchMedia;
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const WS = "11111111-1111-4111-8111-111111111111";
const ENT = "22222222-2222-4222-8222-222222222222";
const FOLDER = "33333333-3333-4333-8333-333333333333";
const FILE = "44444444-4444-4444-8444-444444444444";
const OBL = "66666666-6666-4666-8666-666666666666";
const LIMITS = { storage: { configured: true, missing: [] }, max_bytes: 26214400, file_types: ["pdf", "png"], link_seconds: 300, malware_scan: "not_scanned", malware_scan_words: "Not scanned: no scanner" };

const entities = (over: Record<string, unknown> = {}) => ({
  supported: true as const,
  ...lib.fromWorkspaceEntities({
    entities: [
      { entity_id: ENT, name: "Acme Holdings Inc", legal_form: "company_private", can_read: true, can_write: true, drive: { folders: 7, files: 3, expired: 1, expiring: 2 }, secretarial: { total: 2, overdue: 1, due: 0 }, ...over },
      { entity_id: "77777777-7777-4777-8777-777777777777", name: "Other Co LLC", can_read: false, can_write: false, drive: null, secretarial: null },
    ],
    can_link: { own_firm: { entity_id: ENT, name: "Acme Holdings Inc" }, any_firm: false },
    limits: LIMITS,
  }),
});

const overview = lib.fromEntityOverview({
  entity: { id: ENT, name: "Acme Holdings Inc", legal_form: "company_private", incorporation: { country: "us", subdivision: "us-xx" }, identifiers: [{ scheme: "us_ein", value: "00-0000000" }], status: "active" },
  you: { read: true, write: true, member: true },
  workspaces: [{ id: WS, name: "Acme apps" }],
  drive: { folders: 7, files: 3, expired: 1, expiring: 0, stored_bytes: null },
  secretarial: { total: 2, overdue: 1, due: 0 },
  members: [{ user_id: "u1", name: "Olga", roles: ["developer"] }],
  licences: [{ id: "l1", region: "US", regulator_id: "example_regulator", licence_type: "example_licence", status: "verified", valid_to: null }],
  limits: LIMITS,
})!;

const LISTING = {
  supported: true,
  listing: lib.fromDriveListing({
    folder: { id: FOLDER, name: "Governance" },
    breadcrumb: [{ id: FOLDER, name: "Governance" }],
    folders: [{ id: "88888888-8888-4888-8888-888888888888", name: "2026", files: 0, shared_with_sponsors: true, shared: true }],
    files: [
      { id: FILE, name: "minutes.pdf", folder_id: FOLDER, document_type: "minutes", document_type_label: "Meeting minutes", effective_date: "2026-03-31", expiry_date: "2020-01-01", expiry_state: "expired", version: 2, size_bytes: null, preview: true, uploaded_by: { name: "Olga" }, uploaded_at: "2026-04-01T10:00:00.000Z" },
    ],
    you: { write: true },
  }),
  types: [{ id: "minutes", label: "Meeting minutes", folder: "governance" }],
};

const calendar = lib.fromSecretarial({
  totals: { overdue: 1, due: 0, upcoming: 1, done: 0, not_applicable: null },
  obligations: [
    { id: OBL, type: { id: "annual_report_state", name: "Annual report" }, title: "Annual report to the state", authority: "State office (example)", frequency: "annual", next_due: "2026-01-01", status: "overdue", responsible: { user_id: "u1", name: "Olga" }, evidence: [] },
    { id: "99999999-9999-4999-8999-999999999999", type: { id: "board_meeting", name: "Board meeting" }, title: "Board meeting", frequency: "quarterly", next_due: null, status: "upcoming", evidence: [{ file_id: FILE, name: "minutes.pdf" }] },
  ],
  you: { write: true },
});

describe("Settings → Entities", () => {
  it("is one table with Link entity as its call to action, each row's actions in its menu, and words where Mynt shows nothing", () => {
    const html = renderToStaticMarkup(<EntitiesTab workspaceId={WS} data={entities()} canManage onChanged={() => undefined} />);
    expect(html).toContain('data-tab-panel="entities"');
    expect(html).toMatch(/data-link-entity[^>]*>[\s\S]*?Link entity<\/button>/);
    expect(html).toContain("Acme Holdings Inc");
    expect(html).toContain("1 expired, 2 soon");
    expect(html).toContain("1 overdue");
    expect(html).toContain("Keeps its records");
    expect(html).toContain("Not shown to you");
    expect(html).toContain("Listed only");
    expect(html).toContain('aria-label="Actions for Acme Holdings Inc"');
    expect(html).toContain("data-table-scroll");
    expect(html).not.toContain("Import");
  });

  it("says when Mynt has no entities yet, and a count Mynt doesn't give is Not measured, never 0", () => {
    expect(renderToStaticMarkup(<EntitiesTab workspaceId={WS} data={{ supported: false }} canManage onChanged={() => undefined} />)).toContain("next update");
    const html = renderToStaticMarkup(<EntitiesTab workspaceId={WS} data={entities({ drive: { folders: 7, files: null, expired: 0, expiring: null } })} canManage onChanged={() => undefined} />);
    expect(html).toContain("Not measured");
    expect(lib.sizeOf(null)).toBe("Not measured");
    expect(lib.countOf(undefined)).toBe("Not measured");
    expect(lib.sizeOf(0)).toBe("0 bytes");
  });

  it("Unlink from workspace is only in an owner's or admin's menu", async () => {
    render(<EntitiesTab workspaceId={WS} data={entities()} canManage={false} onChanged={() => undefined} />);
    expect(await rowMenuItems(`[data-row="${ENT}"]`)).toEqual(["Open"]);
    cleanup();
    render(<EntitiesTab workspaceId={WS} data={entities()} canManage onChanged={() => undefined} />);
    expect(await rowMenuItems(`[data-row="${ENT}"]`)).toEqual(["Open", "Unlink from workspace"]);
    // A firm the caller can't read has nothing to open; an owner can still unlink it.
    expect(await rowMenuItems('[data-row="77777777-7777-4777-8777-777777777777"]')).toEqual(["Unlink from workspace"]);
  });
});

describe("an entity's page", () => {
  it("has the metadata card on top, then Documents, Secretarial, Licences and Members tabs", () => {
    const html = renderToStaticMarkup(<EntityPageView overview={overview} tab="licences" onTab={() => undefined} />);
    const card = html.slice(html.indexOf("data-metadata-card"), html.indexOf('role="tablist"'));
    expect(card).toContain("Acme Holdings Inc");
    expect(card).toContain("us_ein: 00-0000000");
    expect(card).toContain("1 overdue");
    expect(card).toContain("compliance stays with the products");
    expect([...html.matchAll(/data-entity-tab="(\w+)"/g)].map((m) => m[1])).toEqual(["documents", "secretarial", "licences", "members"]);
    expect(html).toContain('data-tab-panel="licences"');
    expect(html).toContain("example_licence");
    expect(renderToStaticMarkup(<EntityPageView overview={overview} tab="members" onTab={() => undefined} />)).toContain("Olga");
    expect(lib.entityTabOf("nope")).toBe("documents");
  });

  it("the drive browser: breadcrumb, folders then documents, Upload and New folder, and words for what Mynt doesn't measure", async () => {
    const urls: string[] = [];
    vi.stubGlobal("fetch", async (url: string) => {
      urls.push(url);
      return new Response(JSON.stringify(LISTING), { status: 200 });
    });
    const r = render(<DriveBrowser base={`/api/entities/${ENT}/documents`} linkBase={`/api/entities/${ENT}/documents`} limits={overview.limits} writable entityName="Acme Holdings Inc" initial={{ ...TOP, folder: FOLDER }} />)
    await waitFor(() => expect(r.container.querySelector(`[data-file-row="${FILE}"]`)).not.toBeNull());
    expect(urls[0]).toBe(`/api/entities/${ENT}/documents?folder=${FOLDER}`);
    const crumbs = [...r.container.querySelectorAll("[data-crumb]")].map((c) => c.textContent);
    expect(crumbs).toEqual(["Acme Holdings Inc", "Governance"]);
    const rows = [...r.container.querySelectorAll("[data-folder-row], [data-file-row]")].map((x) => x.textContent);
    expect(rows[0]).toContain("2026");
    expect(rows[1]).toContain("minutes.pdf");
    const text = r.container.textContent ?? "";
    for (const w of ["Meeting minutes", "v2", "Not measured", "Olga", "Upload", "New folder", "Show deleted"]) expect(text).toContain(w);
    expect(text).not.toMatch(/\b0 bytes\b/);
    expect(r.container.querySelector("[data-drive-note]")?.textContent).toContain("Not scanned");
    expect(r.getByLabelText("Shared with sponsors")).toBeTruthy();
    // Search across the drive.
    await act(async () => {
      fireEvent.change(r.getByLabelText("Search this entity's documents by name"), { target: { value: "minutes" } });
      await new Promise((res) => setTimeout(res, 350));
    });
    await waitFor(() => expect(urls.at(-1)).toBe(`/api/entities/${ENT}/documents?folder=${FOLDER}&q=minutes`));
  });

  it("read-only (a firm's Documents tab in the platform admin): no Upload, New folder or changes in a row's menu", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ ...LISTING, listing: { ...LISTING.listing, write: false } }), { status: 200 }));
    const r = render(<DriveBrowser base={`/api/admin/firms/${ENT}/documents`} linkBase={`/api/admin/firms/${ENT}/documents`} limits={null} writable={false} entityName="Acme Holdings Inc" initial={{ ...TOP, folder: FOLDER }} />)
    await waitFor(() => expect(r.container.querySelector(`[data-file-row="${FILE}"]`)).not.toBeNull());
    expect(r.container.querySelector("[data-upload]")).toBeNull();
    expect(r.container.querySelector("[data-new-folder]")).toBeNull();
    expect(await rowMenuItems(`[data-row="file:${FILE}"]`)).toEqual(["View details", "Open in a new tab", "Download"]);
    expect(await rowMenuItems('[data-row="folder:88888888-8888-4888-8888-888888888888"]')).toEqual(["Open"]);
  });

  it("listing addresses carry one filter of each kind at a time", () => {
    expect(listingUrl("/b", { ...TOP, q: " a ", type: ["minutes"], expiry: ["expired"], deleted: true })).toBe("/b?q=a&type=minutes&expiry=expired&deleted=1");
    expect(listingUrl("/b", TOP)).toBe("/b");
  });

  it("Upload takes a dropped file, checks its type and size against this Mynt's limits, and posts it with its details", async () => {
    const posts: FormData[] = [];
    const fetcher = (async (_url: string, init: RequestInit) => {
      posts.push(init.body as FormData);
      return new Response(JSON.stringify({ ok: true, message: "Uploaded 'board.pdf'. Not scanned: this Mynt has no malware scanner set up." }), { status: 200 });
    }) as typeof fetch;
    const done = vi.fn();
    const r = render(<DriveSheet sheet={{ kind: "upload" }} base={`/api/entities/${ENT}/documents`} folder={FOLDER} types={LISTING.types} limits={overview.limits} onClose={() => undefined} onDone={done} fetcher={fetcher} />)
    const zone = document.querySelector("[data-drop-zone]")!
    // Nothing chosen: submitting says so on the field, never a disabled Upload.
    expect(document.querySelector<HTMLButtonElement>("[data-sheet-submit]")!.disabled).toBe(false);
    await submitDrawer();
    expect(fieldError("file")).toBe("Choose a file to upload.");
    await act(async () => void fireEvent.drop(zone, { dataTransfer: { files: [new File(["x"], "run.exe")] } }));
    await waitFor(() => expect(fieldError("file")).toBe("This Mynt takes .pdf, .png files."));
    await act(async () => void fireEvent.drop(zone, { dataTransfer: { files: [new File(["%PDF"], "board.pdf", { type: "application/pdf" })] } }));
    await waitFor(() => expect(fieldError("file")).toBeNull());
    await fill("effective", "2026-03-31");
    await choose("documentType", "minutes");
    await submitDrawer();
    await waitFor(() => expect(done).toHaveBeenCalled());
    expect(posts).toHaveLength(1);
    expect(posts[0].get("folder_id")).toBe(FOLDER);
    expect(posts[0].get("document_type")).toBe("minutes");
    expect(posts[0].get("effective_date")).toBe("2026-03-31");
    expect((posts[0].get("file") as File).name).toBe("board.pdf");
    r.unmount();
  });

  it("Delete is a confirmation that says it can be restored, and posts confirm: true", async () => {
    const bodies: unknown[] = [];
    const fetcher = (async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ ok: true, message: "Deleted." }), { status: 200 });
    }) as typeof fetch;
    render(<DriveSheet sheet={{ kind: "delete", item: { kind: "file", id: FILE, name: "minutes.pdf" } }} base={`/api/entities/${ENT}/documents`} folder={FOLDER} types={[]} limits={null} onClose={() => undefined} onDone={() => undefined} fetcher={fetcher} />)
    expect(document.body.textContent).toContain("can be restored");
    expect(document.body.textContent).toContain("Only a Mynt admin deletes a document for good");
    await act(async () => {
      fireEvent.click(document.querySelector("[data-sheet-submit]")!);
    });
    expect(bodies).toEqual([{ action: "delete", kind: "file", id: FILE, confirm: true }]);
  });
});

describe("the secretarial calendar", () => {
  it("is one table with each status in words, the next due date or Not set, and row actions for whoever keeps it", async () => {
    const onAction = vi.fn();
    const r = render(<SecretarialTable calendar={calendar} onRow={() => undefined} onAction={onAction} />);
    const text = r.container.textContent ?? "";
    for (const w of ["Annual report to the state", "Overdue", "Upcoming", "Every year", "Not set", "Olga", "Nobody named", "1 document"]) expect(text).toContain(w);
    expect(r.container.querySelector('[data-status="overdue"]')?.className).toContain("text-destructive");
    expect(await rowMenuItems(`[data-row="${OBL}"]`)).toEqual(["View details", "Mark done", "Change", "Mark not applicable", "Remove from calendar"]);
    expect(onAction).not.toHaveBeenCalled();
    expect(lib.fromSecretarial({ totals: {} }).totals.overdue).toBeNull();
  });

  it("Add obligation explains Mynt states no law, and sends only what was filled in", async () => {
    const bodies: unknown[] = [];
    const fetcher = (async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ ok: true, message: "Added." }), { status: 200 });
    }) as typeof fetch;
    const types = lib.fromObligationTypes({ types: [{ id: "annual_report_state", name: "Annual report to the state of incorporation", description: "Where that state requires one.", default_frequency: "annual", authority_hint: "Entity to fill" }] });
    render(<ObligationSheet sheet={{ kind: "add" }} base={`/api/entities/${ENT}/secretarial`} docsBase={`/api/entities/${ENT}/documents`} types={types} members={[{ userId: "u1", name: "Olga" }]} onClose={() => undefined} onDone={() => undefined} fetcher={fetcher} />);
    expect(document.body.textContent).toContain("Mynt states no law");
    // The type is required; everything else says "(optional)".
    expect(document.querySelector("[data-form-field=typeId] label")!.textContent).toBe("Type");
    expect(document.querySelector("[data-form-field=authority] label")!.textContent).toBe("Authority(optional)");
    expect(field("notes")!.tagName).toBe("TEXTAREA");
    await fill("nextDue", "2027-03-01");
    await choose("responsible", "u1");
    await submitDrawer();
    expect(bodies).toEqual([{ action: "add", type_id: "annual_report_state", next_due: "2027-03-01", responsible_user_id: "u1" }]);
  });

  it("Add obligation checks a title on blur and on submit, and offers Add another", async () => {
    const bodies: unknown[] = [];
    const fetcher = (async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ ok: true, message: "Added." }), { status: 200 });
    }) as typeof fetch;
    const types = lib.fromObligationTypes({ types: [{ id: "annual_report_state", name: "Annual report", description: "d", default_frequency: "annual" }] });
    render(<ObligationSheet sheet={{ kind: "add" }} base={`/api/entities/${ENT}/secretarial`} docsBase={`/api/entities/${ENT}/documents`} types={types} members={[]} onClose={() => undefined} onDone={() => undefined} fetcher={fetcher} />);
    expect(document.querySelector("[data-add-another]")).not.toBeNull();
    await fill("title", "ab");
    await act(async () => void fireEvent.blur(field("title")!));
    expect(fieldError("title")).toBe("A title is 3 characters or more (or leave it empty).");
    await submitDrawer();
    expect(bodies).toEqual([]);
    expect(document.activeElement).toBe(field("title"));
  });

  it("Mark done picks evidence from the entity's own documents", async () => {
    const bodies: unknown[] = [];
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ listing: { files: [{ id: FILE, name: "minutes.pdf", path: "Governance" }] } }), { status: 200 }));
    const fetcher = (async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return new Response(JSON.stringify({ ok: true, message: "Marked done." }), { status: 200 });
    }) as typeof fetch;
    render(<ObligationSheet sheet={{ kind: "done", o: calendar.obligations[0] }} base={`/api/entities/${ENT}/secretarial`} docsBase={`/api/entities/${ENT}/documents`} types={[]} members={[]} onClose={() => undefined} onDone={() => undefined} fetcher={fetcher} />);
    await waitFor(() => expect(document.querySelector("[data-evidence-picker] input[type=checkbox]")).not.toBeNull(), { timeout: 2000 });
    fireEvent.click(document.querySelector("[data-evidence-picker] input[type=checkbox]")!);
    fireEvent.change(document.querySelector("[data-field=done_on]")!, { target: { value: "2026-12-01" } });
    await act(async () => {
      fireEvent.click(document.querySelector("[data-sheet-submit]")!);
    });
    expect(bodies).toEqual([{ action: "done", obligation_id: OBL, done_on: "2026-12-01", evidence_file_ids: [FILE] }]);
  });

  it("a firm's Secretarial tab in the platform admin is read-only: totals and the table, no changes", async () => {
    vi.stubGlobal("fetch", async () => new Response(JSON.stringify({ supported: true, calendar: { ...calendar, write: false } }), { status: 200 }));
    const r = render(<FirmSecretarialTab firm={{ id: ENT, name: "Acme Holdings Inc" }} />);
    await waitFor(() => expect(r.container.querySelector("[data-firm-secretarial]")).not.toBeNull());
    expect(r.container.textContent).toContain("Not measured");
    expect(r.container.textContent).toContain("never block a promotion");
    expect(await rowMenuItems(`[data-row="${OBL}"]`)).toEqual(["View details"]);
  });
});
