// @vitest-environment jsdom
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render } from "@testing-library/react";
import { renderToStaticMarkup } from "react-dom/server";
import { clickAction, rowMenuItems } from "./row-menu";
import { openFilters, toggle } from "./facet-helpers";

// The customers' audit trail in the studio (components/customer-trail.tsx, lib/customers.ts): the Customers tab's list
// of customers and a customer's page (metadata card, then Activity, Products, Consents, Hand-offs and Money, each a
// table), and the Activity tab's customer events with their filters, peek and Export CSV. Read views only. Invented
// customers only.

vi.mock("next/navigation", () => ({
  usePathname: () => "/",
  useRouter: () => ({ push: () => undefined, replace: () => undefined, prefetch: () => undefined, back: () => undefined }),
}));

const trail = await import("@/components/customer-trail");
const lib = await import("@/lib/customers");

beforeAll(() => {
  window.matchMedia ??= ((q: string) => ({ matches: false, media: q, addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {}, onchange: null, dispatchEvent: () => false })) as unknown as typeof window.matchMedia;
  globalThis.ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
  Element.prototype.scrollIntoView ??= () => undefined;
  Element.prototype.hasPointerCapture ??= () => false;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const P1 = "a".repeat(40);
const P2 = "b".repeat(40);
const LIST_REPLY = {
  scope: "app Saver",
  shows_references: true,
  pseudonyms: { available: true, reason: null },
  unnamed_customers: 0,
  total: 2,
  truncated: false,
  customers: [
    { id: P1, ref: "cust_ada", kind: "app_customer", app: { id: "app-1", name: "Saver" }, environments: ["live", "sandbox"], product_ids: ["green-savings"], first_seen: "2026-11-01T10:00:00.000Z", last_seen: "2026-12-01T10:00:00.000Z", last_event: { kind: "money_settled", label: "Money movement settled" }, events: 9, sessions: 2, handoffs: 1, money_movements: 1 },
    { id: P2, ref: "cust_bo", kind: "app_customer", app: { id: "app-1", name: "Saver" }, environments: ["sandbox"], product_ids: ["green-savings"], first_seen: "2026-11-02T10:00:00.000Z", last_seen: "2026-11-20T10:00:00.000Z", last_event: { kind: "session_started", label: "Session started" }, events: 1, sessions: 1, handoffs: 0, money_movements: 0 },
  ],
  next_cursor: null,
};
const event = (id: string, kind: string, label: string, category: string, environment: string, actor: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  id,
  at: `2026-12-0${id.slice(-1)}T10:00:00.000Z`,
  kind,
  label,
  category,
  environment,
  customer: { id: P1, ref: "cust_ada", kind: "app_customer" },
  app: { id: "app-1", name: "Saver" },
  product_ids: ["green-savings"],
  actor,
  record: { type: "money_movement", id: `rec-${id}` },
  summary: label,
  details: {},
  ...extra,
});
const EVENTS_REPLY = {
  shows_references: true,
  next_cursor: null,
  events: [
    event("e3", "money_settled", "Money movement settled", "money", "live", { type: "partner", label: "Partner firm", name: "Lead Trust", id: "f1" }, { summary: "Money movement settled: on ramp, $25.00", details: { direction: "on_ramp", amount_cents: 2500 } }),
    event("e2", "consent_given", "Consent given", "consent", "sandbox", { type: "client_session", label: "Customer's device (client session)", name: null, id: "s1" }, { record: { type: "client_evidence", id: "ev-1" }, details: { subject: "data_sharing" } }),
    event("e1", "session_started", "Session started", "session", "sandbox", { type: "app_key", label: "App key (the app's server)", name: "test (sandbox)", id: "k1" }, { record: { type: "client_session", id: "s1" } }),
  ],
};
const DETAIL_REPLY = {
  customer: { id: P1, ref: "cust_ada", kind: "app_customer" },
  app: { id: "app-1", name: "Saver" },
  environments: ["live", "sandbox"],
  first_seen: "2026-11-01T10:00:00.000Z",
  last_seen: "2026-12-01T10:00:00.000Z",
  events: 9,
  products: [{ product_id: "green-savings", first_seen: "2026-11-01T10:00:00.000Z", last_seen: "2026-12-01T10:00:00.000Z", events: 9, environments: ["live", "sandbox"] }],
  consents: [{ product_id: "green-savings", purpose: "data_sharing", state: "given", at: "2026-12-02T10:00:00.000Z", environment: "sandbox", evidence_id: "ev-1" }],
  disclosures: [{ product_id: "green-savings", document: "kfs", at: "2026-12-02T09:00:00.000Z", environment: "sandbox", evidence_id: "ev-0" }],
  handoffs: [{ id: "h1", product_id: "green-savings", action: "deep_link", status: "completed", started_at: "2026-12-02T10:00:00.000Z", resolved_at: "2026-12-02T11:00:00.000Z", environment: "live" }],
  money: [{ id: "m1", product_id: "green-savings", direction: "on_ramp", amount_cents: 2500, settled_amount_cents: 2500, status: "settled", requested_at: "2026-12-03T10:00:00.000Z", updated_at: "2026-12-03T11:00:00.000Z", environment: "live" }],
  services: [{ id: "r1", product_id: "green-savings", service_type: "identity_check", status: "completed", requested_at: "2026-12-03T09:00:00.000Z", updated_at: "2026-12-03T09:01:00.000Z", environment: "live" }],
  enrollments: [],
};

const click = async (sel: string) => {
  const el = document.querySelector(sel) as HTMLElement | null;
  expect(el, sel).not.toBeNull();
  await act(async () => void fireEvent.click(el!));
};
const rows = () => [...document.querySelectorAll("[data-row]")].map((r) => r.getAttribute("data-row"));

describe("lib/customers: Mynt's replies", () => {
  it("reads the list, the trail and a customer; what Mynt didn't say is Not measured, never 0", () => {
    const list = lib.customerListFrom(LIST_REPLY)!;
    expect(list.customers.map((c) => [c.ref, c.environments, c.handoffs])).toEqual([
      ["cust_ada", ["live", "sandbox"], 1],
      ["cust_bo", ["sandbox"], 0],
    ]);
    const unmeasured = lib.customerListFrom({ ...LIST_REPLY, customers: [{ ...LIST_REPLY.customers[0], handoffs: undefined }] })!;
    expect(lib.countWords(unmeasured.customers[0].handoffs)).toBe(lib.NOT_MEASURED);
    expect(lib.customerCsvRow(unmeasured.customers[0])[10]).toBe("Not measured");
    expect(lib.customerListFrom({})).toBeNull();
    const events = lib.customerEventsFrom(EVENTS_REPLY)!;
    expect(events.events[0].details).toEqual([
      ["Direction", "on_ramp"],
      ["Amount", "$25.00"],
    ]);
    expect(lib.actorWords(events.events[0])).toBe("Partner firm: Lead Trust");
    expect(lib.customerDetailFrom(DETAIL_REPLY)!.money[0].amountCents).toBe(2500);
    // A pseudonym-only reply names the customer by a short pseudonym.
    expect(lib.customerName({ id: P1, ref: null, kind: "app_customer" })).toBe(`${"a".repeat(12)}…`);
    expect(lib.customerName({ id: P1, ref: null, kind: "consumer" })).toBe(`Consumer ${"a".repeat(12)}…`);
    expect(lib.customerName({ id: null, ref: null })).toBe("Unnamed customer");
  });

  it("filters the trail by search, category, kind, environment and who", () => {
    const { events } = lib.customerEventsFrom(EVENTS_REPLY)!;
    const ids = (f: Partial<typeof lib.NO_EVENT_FILTERS>) => lib.filterEvents(events, { ...lib.NO_EVENT_FILTERS, ...f }).map((e) => e.id);
    expect(ids({})).toEqual(["e3", "e2", "e1"]);
    expect(ids({ category: ["consent"] })).toEqual(["e2"]);
    expect(ids({ environment: ["live"] })).toEqual(["e3"]);
    expect(ids({ actor: ["app_key"] })).toEqual(["e1"]);
    expect(ids({ kind: ["session_started", "money_settled"] })).toEqual(["e3", "e1"]);
    expect(ids({ query: "lead trust" })).toEqual(["e3"]);
    expect(ids({ query: "ev-1" })).toEqual(["e2"]);
  });
});

describe("the Customers tab: the list and a customer's page", () => {
  const data = () => lib.customerListFrom(LIST_REPLY)!;

  it("one row per customer, by the app's own reference for its owners; search, Filters, the date range and Export CSV", async () => {
    const blobs: Blob[] = [];
    vi.stubGlobal("URL", Object.assign(URL, { createObjectURL: (b: Blob) => (blobs.push(b), "blob:x"), revokeObjectURL: () => undefined }));
    const opened: string[] = [];
    const dates: string[][] = [];
    render(<trail.CustomersListView data={data()} limit={500} onOpen={(c) => opened.push(c.ref!)} from="" to="" onDates={(f, t) => dates.push([f, t])} now={new Date("2026-12-07T12:00:00Z")} />);
    expect(rows()).toEqual([P1, P2]);
    expect(document.body.textContent).toContain("cust_ada");
    // Labelled toolbar buttons, no icon-only ones: Export CSV, and Filters.
    expect(document.querySelector("[data-export]")!.textContent).toContain("Export CSV");
    expect(document.querySelector("[data-import]")).toBeNull();
    await openFilters();
    await toggle("environment", "live");
    expect(rows()).toEqual([P1]);
    await toggle("environment", "live");
    const search = document.querySelector('input[aria-label^="Search customers"]') as HTMLInputElement;
    await act(async () => void fireEvent.change(search, { target: { value: "bo" } }));
    expect(rows()).toEqual([P2]);
    await click("[data-export]");
    const csv = await new Promise<string>((done) => {
      const r = new FileReader();
      r.onload = () => done(String(r.result));
      r.readAsText(blobs[0]);
    });
    expect(csv.split("\r\n")[0]).toBe(lib.CUSTOMERS_CSV_HEAD.join(","));
    expect(csv).toContain("cust_bo");
    expect(csv).not.toContain("cust_ada");
    // The date range is the studio's own, with its quick choices; picking one asks Mynt again.
    await click('[data-filter="Active"]');
    await click('[data-date-preset="last-7"]');
    expect(dates).toHaveLength(1);
    // A row opens the customer; Open customer is in its actions menu too.
    await click(`[data-row="${P2}"]`);
    expect(opened).toEqual(["cust_bo"]);
    expect(await rowMenuItems(`[data-row="${P2}"]`)).toEqual(["Open customer"]);
    await clickAction(`[data-open-customer="${P2}"]`);
    expect(opened).toEqual(["cust_bo", "cust_bo"]);
  });

  it("a product's firm sees pseudonyms only, and is told why", () => {
    const pseudonymous = lib.customerListFrom({ ...LIST_REPLY, shows_references: false, customers: LIST_REPLY.customers.map(({ ref: _r, ...c }) => c) })!;
    const html = renderToStaticMarkup(<trail.CustomersListView data={pseudonymous} limit={500} onOpen={() => undefined} from="" to="" onDates={() => undefined} />);
    expect(html).not.toContain("cust_ada");
    expect(html).toContain(`${"a".repeat(12)}…`);
    expect(html).toContain("only the app&#x27;s workspace owners and admins see its own references");
  });

  it("a customer's page: metadata card, then Activity, Products, Consents, Hand-offs and Money, each a table", async () => {
    const detail = lib.customerDetailFrom(DETAIL_REPLY)!;
    const events = lib.customerEventsFrom(EVENTS_REPLY)!;
    let back = 0;
    render(<trail.CustomerDetailView detail={detail} events={{ kind: "ready", data: events }} onBack={() => back++} />);
    expect(document.querySelector("[data-metadata-card]")!.textContent).toContain("cust_ada");
    expect([...document.querySelectorAll("[data-detail-tab]")].map((t) => t.textContent)).toEqual(["Activity", "Products", "Consents", "Hand-offs", "Money"]);
    expect(rows()).toEqual(["e3", "e2", "e1"]);
    expect(document.body.textContent).toContain("Partner firm: Lead Trust");
    await click('[data-detail-tab="consents"]');
    expect(document.body.textContent).toContain("Consent given");
    expect(document.body.textContent).toContain("Disclosure shown");
    await click('[data-detail-tab="handoffs"]');
    expect(rows()).toEqual(["h1", "r1"]);
    await click('[data-detail-tab="money"]');
    expect(rows()).toEqual(["m1"]);
    expect(document.body.textContent).toContain("$25.00");
    expect(document.body.textContent).toContain("Settled");
    await click("[data-back]");
    expect(back).toBe(1);
  });

  it("loads from the route, opens a customer by reference, and shows Mynt's refusal as Not available with why", async () => {
    const urls: string[] = [];
    const fetcher = (async (url: string) => {
      urls.push(url);
      if (url.includes("view=list")) return new Response(JSON.stringify({ list: lib.customerListFrom(LIST_REPLY), limit: 500 }));
      if (url.includes("view=detail")) return new Response(JSON.stringify({ detail: lib.customerDetailFrom(DETAIL_REPLY) }));
      return new Response(JSON.stringify({ events: lib.customerEventsFrom(EVENTS_REPLY), limit: 500 }));
    }) as unknown as typeof fetch;
    render(<trail.CustomersList scope={{ kind: "app", id: "app-1" }} fetcher={fetcher} />);
    await act(async () => undefined);
    expect(urls).toEqual(["/api/customers?view=list&app_id=app-1"]);
    await click(`[data-row="${P1}"]`);
    await act(async () => undefined);
    expect(urls.slice(1).sort()).toEqual(["/api/customers?view=detail&app_id=app-1&customer_ref=cust_ada", "/api/customers?view=events&app_id=app-1&customer_ref=cust_ada"]);
    expect(document.querySelector("[data-metadata-card]")).not.toBeNull();
    cleanup();
    const refusing = (async () => new Response(JSON.stringify({ error: "mynt_refused", message: "Only the workspace's owners and admins see the app's customers" }), { status: 422 })) as unknown as typeof fetch;
    render(<trail.CustomersList scope={{ kind: "app", id: "app-1" }} fetcher={refusing} />);
    await act(async () => undefined);
    expect(document.querySelector("[data-not-available]")!.textContent).toBe("Not available. Only the workspace's owners and admins see the app's customers");
    expect(document.body.textContent).not.toMatch(/\b0 customers\b/);
  });
});

describe("the Activity tab: customer events", () => {
  it("newest first; Filters by event type, event, environment and who; a row's details in a peek with its evidence", async () => {
    const data = lib.customerEventsFrom(EVENTS_REPLY)!;
    render(<trail.CustomerEventsView data={data} limit={500} from="" to="" onDates={() => undefined} />);
    expect(rows()).toEqual(["e3", "e2", "e1"]);
    await openFilters();
    expect([...document.querySelectorAll("[data-filters-menu] [data-facet-heading]")].map((h) => h.textContent)).toEqual(["Event type", "Event", "Environment", "Who"]);
    await toggle("category", "consent");
    expect(rows()).toEqual(["e2"]);
    await toggle("category", "consent");
    await toggle("environment", "live");
    expect(rows()).toEqual(["e3"]);
    await toggle("environment", "live");
    await toggle("actor", "app_key");
    expect(rows()).toEqual(["e1"]);
    await toggle("actor", "app_key");
    expect(await rowMenuItems('[data-row="e3"]')).toEqual(["View details"]);
    await clickAction('[data-view-event="e3"]');
    const peek = document.querySelector('[data-admin-peek="customer-event"]')!;
    expect(peek.textContent).toContain("Money movement settled");
    expect(peek.textContent).toContain("money_movement: rec-e3");
    expect(peek.textContent).toContain("Partner firm: Lead Trust");
    expect(peek.textContent).toContain("$25.00");
  });

  it("says when only the newest events are loaded, and has nothing to say as 0 when there are none", () => {
    const html = renderToStaticMarkup(<trail.CustomerEventsView data={{ events: [], more: false, showsReferences: false }} limit={500} from="" to="" onDates={() => undefined} />);
    expect(html).toContain("Nothing has happened to a customer yet.");
    const more = renderToStaticMarkup(<trail.CustomerEventsView data={{ ...lib.customerEventsFrom(EVENTS_REPLY)!, more: true }} limit={500} from="" to="" onDates={() => undefined} />);
    expect(more).toContain("The newest 500 events are loaded");
  });
});
