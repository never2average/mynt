// The customers' audit trail in Mynt Studio: an app's or a product's end customers (list_customers), one customer
// (get_customer) and what happened to them (list_customer_activity), read from Mynt as the signed-in user. Mynt decides
// who sees what: the app's workspace owners and admins see their app's own customer references; a product's firm and
// its licence providers see pseudonyms only. Mynt admins have no access to end customers' data: Mynt refuses them like
// any outsider, and the platform admin has no Customers page. Pure: the route reads Mynt's replies into these shapes,
// and the views and the tests share them.
// Nothing here is ever shown as 0 for want of an answer: what Mynt didn't say is "Not measured".

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const strs = (v: unknown): string[] => arr(v).filter((x): x is string => typeof x === "string");

export type CustomerScope = { kind: "app"; id: string } | { kind: "product"; id: string };
export const scopeParams = (s: CustomerScope) => (s.kind === "app" ? { app_id: s.id } : { product_id: s.id });
export const scopeQuery = (s: CustomerScope) => (s.kind === "app" ? `app_id=${encodeURIComponent(s.id)}` : `product_id=${encodeURIComponent(s.id)}`);

export const NOT_MEASURED = "Not measured";
export const ENVIRONMENTS = ["live", "sandbox"] as const;
export type Environment = (typeof ENVIRONMENTS)[number];
export const ENVIRONMENT_LABELS: Record<Environment, string> = { live: "Live", sandbox: "Sandbox" };

export const EVENT_CATEGORIES = ["session", "consent", "data", "handoff", "service", "identity", "ramp", "money", "enrolment"] as const;
export type EventCategory = (typeof EVENT_CATEGORIES)[number];
export const CATEGORY_LABELS: Record<EventCategory, string> = {
  session: "Sessions",
  consent: "Disclosures & consent",
  data: "Data stored & erased",
  handoff: "Hand-offs",
  service: "Vendor services (identity checks, transfers)",
  identity: "Identity verification",
  ramp: "Ramp links",
  money: "Money movements",
  enrolment: "Enrolments",
};
export const isCategory = (v: unknown): v is EventCategory => typeof v === "string" && (EVENT_CATEGORIES as readonly string[]).includes(v);

// ---- one customer, as a list row ----

export type CustomerRow = {
  key: string; // unique in the list: the pseudonym, else the app and reference
  id: string | null; // the pseudonym (null where Mynt can't make one on this server)
  ref: string | null; // the app's own reference: only for the app's workspace owners and admins
  kind: "app_customer" | "consumer";
  inApp: { id: string; name: string | null } | null;
  environments: Environment[];
  productIds: string[];
  firstSeen: string | null;
  lastSeen: string | null;
  lastEvent: string | null;
  events: number | null;
  sessions: number | null;
  handoffs: number | null;
  moneyMovements: number | null;
};
export type CustomerList = { customers: CustomerRow[]; total: number | null; truncated: boolean; showsReferences: boolean; pseudonymNote: string | null; unnamed: number | null; scope: string | null };

const envs = (v: unknown): Environment[] => strs(v).filter((e): e is Environment => e === "live" || e === "sandbox");
const appOf = (v: unknown) => (isObj(v) && str(v.id) ? { id: str(v.id)!, name: str(v.name) } : null);

export function customerListFrom(reply: unknown): CustomerList | null {
  if (!isObj(reply) || !Array.isArray(reply.customers)) return null;
  const pseudonyms = isObj(reply.pseudonyms) ? reply.pseudonyms : {};
  return {
    customers: reply.customers.filter(isObj).map((c) => {
      const id = str(c.id);
      const ref = str(c.ref);
      const inApp = appOf(c["app"]);
      return {
        key: id ?? `${inApp?.id ?? ""}:${ref ?? ""}`,
        id,
        ref,
        kind: c.kind === "consumer" ? "consumer" : "app_customer",
        inApp,
        environments: envs(c.environments),
        productIds: strs(c.product_ids),
        firstSeen: str(c.first_seen),
        lastSeen: str(c.last_seen),
        lastEvent: isObj(c.last_event) ? str(c.last_event.label) : null,
        events: num(c.events),
        sessions: num(c.sessions),
        handoffs: num(c.handoffs),
        moneyMovements: num(c.money_movements),
      };
    }),
    total: num(reply.total),
    truncated: reply.truncated === true,
    showsReferences: reply.shows_references === true,
    pseudonymNote: pseudonyms.available === false ? str(pseudonyms.reason) : null,
    unnamed: num(reply.unnamed_customers),
    scope: str(reply.scope),
  };
}

// How a customer is named on screen: the app's own reference where the caller is shown it, else a short pseudonym.
export const shortPseudonym = (id: string | null) => (id ? (id.length > 14 ? `${id.slice(0, 12)}…` : id) : null);
export function customerName(c: { id: string | null; ref?: string | null; kind?: string }): string {
  if (c.ref && !c.ref.startsWith("consumer:")) return c.ref;
  const p = shortPseudonym(c.id);
  if (p) return c.kind === "consumer" ? `Consumer ${p}` : p;
  return "Unnamed customer";
}

// ---- the trail ----

export type CustomerEvent = {
  id: string;
  at: string | null;
  kind: string;
  label: string;
  category: EventCategory | null;
  environment: Environment;
  customer: { id: string | null; ref: string | null; kind: string } | null;
  inApp: { id: string; name: string | null } | null;
  productIds: string[];
  actor: { type: string; label: string; name: string | null; id: string | null };
  record: { type: string; id: string };
  summary: string;
  details: [string, string][];
};
export type CustomerEvents = { events: CustomerEvent[]; more: boolean; showsReferences: boolean };

const detailText = (v: unknown): string => (Array.isArray(v) ? v.map(String).join(", ") || "none" : typeof v === "boolean" ? (v ? "yes" : "no") : String(v));
const DETAIL_LABELS: Record<string, string> = {
  action: "Action",
  service_type: "Service",
  subject: "Document or purpose",
  field: "Field",
  source: "How it came",
  scopes: "Scopes",
  expires_at: "Expires",
  contract_hash: "Contract",
  content_hash: "Content hash",
  consent_purpose: "Consent purpose",
  direction: "Direction",
  amount_cents: "Amount",
  settled_amount_cents: "Settled amount",
  status_detail: "Status detail",
  status_reason: "Reason",
  refusal: "Refusal",
  would_refuse: "Live would refuse",
  product_version: "Product version",
  fields: "Fields erased",
  erased: "Fields erased (count)",
  backfilled: "Recorded from the earlier records",
};
export const dollars = (cents: number | null) => (cents === null ? NOT_MEASURED : new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" }).format(cents / 100));

export function customerEventsFrom(reply: unknown): CustomerEvents | null {
  if (!isObj(reply) || !Array.isArray(reply.events)) return null;
  return {
    events: reply.events.filter(isObj).map((e) => {
      const actor = isObj(e.actor) ? e.actor : {};
      const record = isObj(e.record) ? e.record : {};
      const customer = isObj(e.customer) ? { id: str(e.customer.id), ref: str(e.customer.ref), kind: str(e.customer.kind) ?? "app_customer" } : null;
      const details = isObj(e.details) ? e.details : {};
      return {
        id: str(e.id) ?? "",
        at: str(e.at),
        kind: str(e.kind) ?? "",
        label: str(e.label) ?? str(e.kind) ?? "Event",
        category: isCategory(e.category) ? e.category : null,
        environment: e.environment === "live" ? "live" : "sandbox",
        customer,
        inApp: appOf(e["app"]),
        productIds: strs(e.product_ids),
        actor: { type: str(actor.type) ?? "system", label: str(actor.label) ?? "Mynt", name: str(actor.name), id: str(actor.id) },
        record: { type: str(record.type) ?? "", id: str(record.id) ?? "" },
        summary: str(e.summary) ?? str(e.label) ?? "",
        details: Object.entries(details).map(([k, v]) => [DETAIL_LABELS[k] ?? k, k.endsWith("_cents") && typeof v === "number" ? dollars(v) : detailText(v)] as [string, string]),
      } satisfies CustomerEvent;
    }),
    more: typeof reply.next_cursor === "string" && reply.next_cursor.length > 0,
    showsReferences: reply.shows_references === true,
  };
}

export const actorWords = (e: CustomerEvent) => (e.actor.name ? `${e.actor.label}: ${e.actor.name}` : e.actor.label);
export const recordWords = (e: CustomerEvent) => `${e.record.type.replace(/_/g, " ")} ${e.record.id}`;

// Search and the filters a list of events offers, over what was loaded.
export type EventFilters = { query: string; category: string[]; kind: string[]; environment: string[]; actor: string[]; from: string; to: string };
export const NO_EVENT_FILTERS: EventFilters = { query: "", category: [], kind: [], environment: [], actor: [], from: "", to: "" };

export function filterEvents(events: CustomerEvent[], f: EventFilters): CustomerEvent[] {
  const q = f.query.trim().toLowerCase();
  return events.filter(
    (e) =>
      (!f.category.length || (e.category !== null && f.category.includes(e.category))) &&
      (!f.kind.length || f.kind.includes(e.kind)) &&
      (!f.environment.length || f.environment.includes(e.environment)) &&
      (!f.actor.length || f.actor.includes(e.actor.type)) &&
      (!q ||
        [e.summary, e.label, actorWords(e), e.record.id, e.customer?.ref, e.customer?.id, e.inApp?.name, ...e.productIds, ...e.details.map(([, v]) => v)].some((x) => typeof x === "string" && x.toLowerCase().includes(q))),
  );
}

export function eventFacets(events: CustomerEvent[]) {
  const uniq = (pairs: [string, string][]) => [...new Map(pairs).entries()].map(([value, label]) => ({ value, label }));
  return {
    category: EVENT_CATEGORIES.filter((c) => events.some((e) => e.category === c)).map((c) => ({ value: c, label: CATEGORY_LABELS[c] })),
    kind: uniq(events.map((e) => [e.kind, e.label])).sort((a, b) => a.label.localeCompare(b.label)),
    environment: ENVIRONMENTS.map((e) => ({ value: e, label: ENVIRONMENT_LABELS[e] })),
    actor: uniq(events.map((e) => [e.actor.type, e.actor.label])),
  };
}

export const EVENTS_CSV_HEAD = ["When", "Event", "Category", "Environment", "Customer", "Pseudonym", "App", "Products", "Who", "Record type", "Record id", "Details"];
export const eventCsvRow = (e: CustomerEvent): string[] => [
  e.at ?? "",
  e.label,
  e.category ?? "",
  e.environment,
  e.customer?.ref ?? "",
  e.customer?.id ?? "",
  e.inApp?.name ?? e.inApp?.id ?? "",
  e.productIds.join(" "),
  actorWords(e),
  e.record.type,
  e.record.id,
  e.details.map(([k, v]) => `${k}: ${v}`).join("; "),
];

export const CUSTOMERS_CSV_HEAD = ["Customer", "Pseudonym", "App", "Environments", "Products", "First seen", "Last seen", "Latest event", "Events", "Sessions", "Hand-offs", "Money movements"];
const count = (n: number | null) => (n === null ? NOT_MEASURED : String(n));
export const customerCsvRow = (c: CustomerRow): string[] => [
  c.ref ?? "",
  c.id ?? "",
  c.inApp?.name ?? c.inApp?.id ?? "",
  c.environments.join(" "),
  c.productIds.join(" "),
  c.firstSeen ?? "",
  c.lastSeen ?? "",
  c.lastEvent ?? "",
  count(c.events),
  count(c.sessions),
  count(c.handoffs),
  count(c.moneyMovements),
];
export const countWords = count;

export type CustomerFilters = { query: string; environment: string[]; product: string[]; from: string; to: string };
export const NO_CUSTOMER_FILTERS: CustomerFilters = { query: "", environment: [], product: [], from: "", to: "" };
export function filterCustomers(rows: CustomerRow[], f: CustomerFilters): CustomerRow[] {
  const q = f.query.trim().toLowerCase();
  return rows.filter(
    (c) =>
      (!f.environment.length || c.environments.some((e) => f.environment.includes(e))) &&
      (!f.product.length || c.productIds.some((p) => f.product.includes(p))) &&
      (!q || [c.ref, c.id, c.inApp?.name, c.lastEvent, ...c.productIds].some((x) => typeof x === "string" && x.toLowerCase().includes(q))),
  );
}

// ---- one customer ----

export type CustomerDetail = {
  id: string | null;
  ref: string | null;
  kind: string;
  inApp: { id: string; name: string | null } | null;
  environments: Environment[];
  firstSeen: string | null;
  lastSeen: string | null;
  events: number | null;
  products: { productId: string; firstSeen: string | null; lastSeen: string | null; events: number | null; environments: Environment[] }[];
  consents: { productId: string | null; purpose: string; state: string; at: string | null; environment: Environment; evidenceId: string }[];
  disclosures: { productId: string | null; document: string; at: string | null; environment: Environment; evidenceId: string }[];
  handoffs: { id: string; productId: string | null; action: string | null; status: string; startedAt: string | null; resolvedAt: string | null; environment: Environment }[];
  money: { id: string; productId: string | null; direction: string | null; amountCents: number | null; settledCents: number | null; status: string; requestedAt: string | null; updatedAt: string | null; environment: Environment }[];
  services: { id: string; productId: string | null; serviceType: string | null; status: string; requestedAt: string | null; updatedAt: string | null; environment: Environment }[];
  enrollments: { id: string; productId: string | null; status: string; enrolledAt: string | null }[];
};

const env1 = (v: unknown): Environment => (v === "live" ? "live" : "sandbox");
export function customerDetailFrom(reply: unknown): CustomerDetail | null {
  if (!isObj(reply) || !isObj(reply.customer)) return null;
  const c = reply.customer;
  const list = (k: string) => arr(reply[k]).filter(isObj);
  return {
    id: str(c.id),
    ref: str(c.ref),
    kind: str(c.kind) ?? "app_customer",
    inApp: appOf(reply["app"]),
    environments: envs(reply.environments),
    firstSeen: str(reply.first_seen),
    lastSeen: str(reply.last_seen),
    events: num(reply.events),
    products: list("products").map((p) => ({ productId: str(p.product_id) ?? "", firstSeen: str(p.first_seen), lastSeen: str(p.last_seen), events: num(p.events), environments: envs(p.environments) })),
    consents: list("consents").map((x) => ({ productId: str(x.product_id), purpose: str(x.purpose) ?? "", state: str(x.state) ?? "", at: str(x.at), environment: env1(x.environment), evidenceId: str(x.evidence_id) ?? "" })),
    disclosures: list("disclosures").map((x) => ({ productId: str(x.product_id), document: str(x.document) ?? "", at: str(x.at), environment: env1(x.environment), evidenceId: str(x.evidence_id) ?? "" })),
    handoffs: list("handoffs").map((h) => ({ id: str(h.id) ?? "", productId: str(h.product_id), action: str(h.action), status: str(h.status) ?? "", startedAt: str(h.started_at), resolvedAt: str(h.resolved_at), environment: env1(h.environment) })),
    money: list("money").map((m) => ({
      id: str(m.id) ?? "",
      productId: str(m.product_id),
      direction: str(m.direction),
      amountCents: num(m.amount_cents),
      settledCents: num(m.settled_amount_cents),
      status: str(m.status) ?? "",
      requestedAt: str(m.requested_at),
      updatedAt: str(m.updated_at),
      environment: env1(m.environment),
    })),
    services: list("services").map((s) => ({ id: str(s.id) ?? "", productId: str(s.product_id), serviceType: str(s.service_type), status: str(s.status) ?? "", requestedAt: str(s.requested_at), updatedAt: str(s.updated_at), environment: env1(s.environment) })),
    enrollments: list("enrollments").map((n) => ({ id: str(n.id) ?? "", productId: str(n.product_id), status: str(n.status) ?? "", enrolledAt: str(n.enrolled_at) })),
  };
}

export const whenWords = (iso: string | null) => {
  if (!iso) return "—";
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString("en-US", { month: "short", day: "numeric", year: "numeric", hour: "2-digit", minute: "2-digit", timeZone: "UTC" }) + " UTC";
};
export const STATUS_LABELS: Record<string, string> = {
  started: "Started",
  completed: "Completed",
  failed: "Failed",
  requested: "Requested",
  submitted: "Submitted",
  settled: "Settled",
  reversed: "Reversed",
  pending: "Pending",
  withdrawn: "Withdrawn",
  expired: "Expired",
  discarded: "Didn't go through",
  given: "Given",
  active: "Active",
  cancelled: "Cancelled",
};
export const statusWords = (s: string) => STATUS_LABELS[s] ?? s;
