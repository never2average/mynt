import { createHmac } from "node:crypto";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { productsAnsweredBy } from "./access.js";
import type { Db } from "./db.js";
import { customerKey } from "./money-rails.js";
import { platformSecret } from "./platform-keys.js";
import type { Store, User } from "./store.js";
import { appRole, memberApp } from "./workspaces.js";
import { CUSTOMER_ACTOR_TYPES, type CustomerActorType } from "./customer-events-schema.js";

export { CUSTOMER_ACTOR_TYPES };

// The customers' audit trail: one append-only row for everything that happens to an app's (or a product's) end
// customer, written by the database in the same transaction as the action itself. Each source table has a trigger, so
// no code path (the runtime API, the vendor and ramp flows, the money ledger's SQL functions, an admin closing a
// movement) can change a customer's records without the trail saying so: a client session minted, a disclosure shown,
// consent given or withdrawn, data stored or erased at the customer's request, a hand-off to the product's firm and how
// it ended, a vendor's service (an identity check, a transfer) asked and answered, a partner's identity verification,
// a ramp link, money requested and how it ended, and a consumer's enrolment.
//
// Each row says what happened, when, who or which system did it (actor_type/actor_id: an app key, a customer's client
// session, a vendor or partner firm, a developer, a firm member, a Mynt admin, the consumer, Mynt itself), in which
// environment (sandbox), and the record that evidences it (record_type/record_id). Details hold no values a customer
// gave, no secrets and no redirect addresses: field names, consent purposes, statuses and amounts only.
//
// Customers are known by the app's own opaque reference (customer_ref, as the app sent it). Only the app's workspace
// owners and admins are shown it; the product's own firm and its sponsoring licence providers see a pseudonym: the
// money ledger's keyed customer key (money-rails.ts customerKey) where the vault key is set, else a key from
// MYNT_PSEUDONYM_SECRET, else none (and the list says why). The pseudonym is computed when read, never stored.
//
// Mynt admins have no access to end customers' data. Mynt is the platform, not the regulated firm or the app that
// holds the customer relationship, so the admin role widens nothing here: an admin reads customers only as one of the
// parties above in their own right (an owner or admin of the app's workspace, a member of the product's firm, or of a
// sponsoring licence provider), and is otherwise refused like any outsider.

const T = "financial_products";
type Q = Pick<Db, "query">;

// ---- what can happen ----

export const CUSTOMER_EVENT_CATEGORIES = ["session", "consent", "data", "handoff", "service", "identity", "ramp", "money", "enrolment"] as const;
export type CustomerEventCategory = (typeof CUSTOMER_EVENT_CATEGORIES)[number];

export const CUSTOMER_EVENT_KINDS: Record<string, { label: string; category: CustomerEventCategory }> = {
  session_started: { label: "Session started", category: "session" },
  disclosure_shown: { label: "Disclosure shown", category: "consent" },
  consent_given: { label: "Consent given", category: "consent" },
  consent_withdrawn: { label: "Consent withdrawn", category: "consent" },
  data_stored: { label: "Data stored", category: "data" },
  data_erased: { label: "Data erased at the customer's request", category: "data" },
  handoff_started: { label: "Hand-off to the product's firm", category: "handoff" },
  handoff_completed: { label: "Hand-off completed", category: "handoff" },
  handoff_failed: { label: "Hand-off failed", category: "handoff" },
  service_requested: { label: "Service requested", category: "service" },
  service_pending: { label: "Service pending", category: "service" },
  service_completed: { label: "Service result: completed", category: "service" },
  service_failed: { label: "Service result: failed", category: "service" },
  service_withdrawn: { label: "Service withdrawn", category: "service" },
  service_expired: { label: "Service expired", category: "service" },
  service_reversed: { label: "Service result reversed", category: "service" },
  service_discarded: { label: "Service call didn't go through", category: "service" },
  identity_verified: { label: "Identity verified", category: "identity" },
  identity_suspended: { label: "Identity check didn't pass", category: "identity" },
  ramp_link_requested: { label: "Link to ramp partner requested", category: "ramp" },
  ramp_link_linked: { label: "Linked to ramp partner", category: "ramp" },
  ramp_link_refused: { label: "Ramp link refused", category: "ramp" },
  ramp_link_expired: { label: "Ramp link expired", category: "ramp" },
  money_requested: { label: "Money movement requested", category: "money" },
  money_submitted: { label: "Money movement submitted", category: "money" },
  money_settled: { label: "Money movement settled", category: "money" },
  money_failed: { label: "Money movement failed", category: "money" },
  money_reversed: { label: "Money movement reversed", category: "money" },
  enrolled: { label: "Enrolled", category: "enrolment" },
  enrollment_cancelled: { label: "Enrolment cancelled", category: "enrolment" },
  enrollment_upgraded: { label: "Enrolment moved to the latest version", category: "enrolment" },
};
export const CUSTOMER_EVENT_KIND_IDS = Object.keys(CUSTOMER_EVENT_KINDS) as [string, ...string[]];

export const CUSTOMER_ACTOR_LABELS: Record<CustomerActorType, string> = {
  app_key: "App key (the app's server)",
  client_session: "Customer's device (client session)",
  vendor: "Vendor",
  partner: "Partner firm",
  developer: "Developer",
  firm_member: "Product's firm",
  mynt_admin: "Mynt admin",
  consumer: "The customer",
  system: "Mynt",
  unrecorded: "Not recorded (before Mynt kept this trail)",
};

// ---- who may read whose customers ----

type Scope = {
  where: string; // SQL over customer_events e, with its own parameters from $1
  params: unknown[];
  refs: boolean; // whether the caller is shown the app's own customer references and people's names (its workspace owners and admins)
  label: string;
};

export class CustomerScopeError extends Error {}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// The caller's roles for reading customers. No admin flag: being a Mynt admin grants nothing here. licenceProvider is the
// role held in the caller's own right (an admin's implied licence-provider role doesn't count: server.ts).
export type CustomerRoles = { licenceProvider: boolean; builder: boolean; developer: boolean };

async function sponsoredProducts(db: Q, entityId: string | null): Promise<string[]> {
  if (!entityId) return [];
  const { rows } = await db.query(`SELECT DISTINCT product_id FROM ${T}.sponsorships WHERE provider_entity_id = $1 AND status = 'approved'`, [entityId]);
  return rows.map((r) => (r as { product_id: string }).product_id);
}

// app_id: the app's workspace owners and admins (references shown), or a licence provider for the products it sponsors
// in that app (pseudonyms). product_id: the product's own firm or its sponsors (pseudonyms). Neither: a licence provider
// those of what it sponsors; a builder those of its own products. Nobody, a Mynt admin included, reads every customer.
export async function customerScope(store: Store, user: User, roles: CustomerRoles, o: { app_id?: string; product_id?: string }): Promise<Scope> {
  const firm = ((await store.getUser(user.id)) ?? user).entity_id;
  if (o.app_id) {
    if (!UUID.test(o.app_id)) throw new CustomerScopeError(`No app '${o.app_id}' of yours`);
    const app = await store.getApp(o.app_id);
    if (!app) throw new CustomerScopeError(`No app '${o.app_id}' of yours`);
    const member = roles.developer ? await memberApp(store, user, app.id) : undefined;
    const role = member ? await appRole(store, user, app) : null;
    const productFilter = o.product_id ? { sql: " AND $2 = ANY(e.product_ids)", params: [o.product_id] } : { sql: "", params: [] };
    if (role === "owner" || role === "admin") return { where: `e.app_id = $1${productFilter.sql}`, params: [app.id, ...productFilter.params], refs: true, label: `app ${app.name}` };
    if (member) throw new CustomerScopeError("Only the workspace's owners and admins see the app's customers");
    if (roles.licenceProvider) {
      const mine = (await sponsoredProducts(store.db, firm)).filter((p) => app.product_ids.includes(p) && (!o.product_id || p === o.product_id));
      if (mine.length) return { where: "e.app_id = $1 AND e.product_ids && $2::text[]", params: [app.id, mine], refs: false, label: `app ${app.name}` };
    }
    throw new CustomerScopeError(`No app '${o.app_id}' of yours`);
  }
  if (o.product_id) {
    const ok =
      (roles.builder && (await productsAnsweredBy(store, user)).some((p) => p.product.id === o.product_id)) ||
      (roles.licenceProvider && (await sponsoredProducts(store.db, firm)).includes(o.product_id));
    if (!ok) throw new CustomerScopeError(`No product '${o.product_id}' of yours (only its own firm and its licence providers see its customers)`);
    return { where: "$1 = ANY(e.product_ids)", params: [o.product_id], refs: false, label: `product ${o.product_id}` };
  }
  const products = new Set<string>();
  if (roles.licenceProvider) for (const p of await sponsoredProducts(store.db, firm)) products.add(p);
  if (roles.builder) for (const p of await productsAnsweredBy(store, user)) products.add(p.product.id);
  if (!products.size) throw new CustomerScopeError("Name the app (app_id) or the product (product_id) whose customers you want");
  return { where: "e.product_ids && $1::text[]", params: [[...products]], refs: false, label: "the products you sponsor or build" };
}

// ---- pseudonyms ----

const pseudonymSecret = () => platformSecret("MYNT_PSEUDONYM_SECRET")?.trim() || null;

// The name everyone but the app's owners and admins knows a customer by: the ledger's keyed customer key, so a
// licence provider can match it with list_money_movements; else one keyed from MYNT_PSEUDONYM_SECRET; else none.
export function customerPseudonym(appId: string | null, ref: string | null): string | null {
  if (!ref) return null;
  const k = customerKey(appId, ref);
  if (k) return k;
  const s = pseudonymSecret();
  return s ? `p_${createHmac("sha256", s).update(`customer:${appId ?? ""}:${ref}`).digest("hex").slice(0, 38)}` : null;
}
export const PSEUDONYMS_UNAVAILABLE =
  "Mynt can't name customers by pseudonym on this server: neither its vault key (MYNT_VAULT_KEY) nor MYNT_PSEUDONYM_SECRET is set. Events still appear, without a customer.";

// ---- reading ----

const ENVIRONMENTS = ["all", "live", "sandbox"] as const;
type Environment = (typeof ENVIRONMENTS)[number];
const envSql = (env: Environment, n: number) => (env === "all" ? { sql: "", params: [] } : { sql: ` AND e.sandbox = $${n}`, params: [env === "sandbox"] });

const iso = (v: unknown) => (v instanceof Date ? v.toISOString() : v ? new Date(String(v)).toISOString() : null);
const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");
const dec = <T>(c: string | undefined): T | null => {
  if (!c) return null;
  try {
    return JSON.parse(Buffer.from(c, "base64url").toString("utf8")) as T;
  } catch {
    return null;
  }
};

type Row = Record<string, unknown>;

// The (app, reference) pairs in scope whose pseudonym is `id`: computed from the references the trail holds, since a
// pseudonym can't be turned back.
async function refsForPseudonym(db: Q, scope: Scope, id: string): Promise<{ app_id: string | null; ref: string }[]> {
  const { rows } = await db.query(`SELECT DISTINCT e.app_id::text AS app_id, e.customer_ref AS ref FROM ${T}.customer_events e WHERE ${scope.where} AND e.customer_ref IS NOT NULL`, scope.params);
  return (rows as { app_id: string | null; ref: string }[]).filter((r) => customerPseudonym(r.app_id, r.ref) === id);
}

// A customer filter as SQL: by the app's own reference (owners and admins only) or by pseudonym. Rows that know the
// customer only by the ledger's key (a money movement whose run was never kept) match on that key.
async function customerFilter(db: Q, scope: Scope, o: { customer?: string; customer_ref?: string }, n: number): Promise<{ sql: string; params: unknown[] } | null> {
  if (o.customer_ref) {
    if (!scope.refs) throw new CustomerScopeError("Only the app's workspace owners and admins look customers up by their reference; use the customer's pseudonym (customer)");
    return { sql: ` AND (e.customer_ref = $${n} OR (e.customer_ref IS NULL AND e.customer_key = $${n + 1}))`, params: [o.customer_ref, customerKey(String(scope.params[0]), o.customer_ref)] };
  }
  if (!o.customer) return null;
  const pairs = await refsForPseudonym(db, scope, o.customer);
  return {
    sql: ` AND (e.customer_key = $${n} OR EXISTS (SELECT 1 FROM unnest($${n + 1}::text[], $${n + 2}::text[]) AS c(app, ref) WHERE e.customer_ref = c.ref AND e.app_id IS NOT DISTINCT FROM c.app::uuid))`,
    params: [o.customer, pairs.map((p) => p.app_id), pairs.map((p) => p.ref)],
  };
}

type ActorNames = { users: Map<string, string>; firms: Map<string, string>; keys: Map<string, string> };
async function actorNames(db: Q, rows: Row[]): Promise<ActorNames> {
  const ids = (type: string) => [...new Set(rows.filter((r) => r.actor_type === type && typeof r.actor_id === "string" && UUID.test(r.actor_id as string)).map((r) => r.actor_id as string))];
  const users = [...ids("developer"), ...ids("firm_member"), ...ids("mynt_admin")];
  const firms = [...ids("vendor"), ...ids("partner")];
  const keys = ids("app_key");
  const q = async (sql: string, list: string[]) => (list.length ? ((await db.query(sql, [list])).rows as { id: string; name: string }[]) : []);
  return {
    users: new Map((await q(`SELECT id::text, name FROM ${T}.users WHERE id::text = ANY($1)`, users)).map((r) => [r.id, r.name])),
    firms: new Map((await q(`SELECT id::text, name FROM ${T}.entities WHERE id::text = ANY($1)`, firms)).map((r) => [r.id, r.name])),
    keys: new Map((await q(`SELECT id::text, label || ' (' || environment || ')' AS name FROM ${T}.api_keys WHERE id::text = ANY($1)`, keys)).map((r) => [r.id, r.name])),
  };
}

// What each role is shown of who did it. Firms are named to everyone (they're on Mynt by name); people only to the app's
// owners and admins; app keys and sessions by their id (a record, not a secret).
function actorOf(r: Row, scope: Scope, names: ActorNames) {
  const type = r.actor_type as CustomerActorType;
  const id = (r.actor_id as string | null) ?? null;
  const person = type === "developer" || type === "firm_member" || type === "mynt_admin";
  const consumer = type === "consumer";
  const name =
    (type === "vendor" || type === "partner") && id ? (names.firms.get(id) ?? null)
    : type === "app_key" && id && scope.refs ? (names.keys.get(id) ?? null)
    : person && id && scope.refs ? (names.users.get(id) ?? null)
    : null;
  return { type, label: CUSTOMER_ACTOR_LABELS[type] ?? type, id: (person && !scope.refs) || consumer ? null : id, name };
}

const DETAIL_KEYS = ["action", "service_type", "subject", "field", "source", "scopes", "expires_at", "contract_hash", "content_hash", "consent_purpose", "direction", "amount_cents", "settled_amount_cents", "status_detail", "status_reason", "refusal", "would_refuse", "product_version", "fields", "erased", "backfilled"];
const detailsOf = (d: unknown) => Object.fromEntries(Object.entries((d ?? {}) as Row).filter(([k]) => DETAIL_KEYS.includes(k)));

function summaryOf(kind: string, d: Row): string {
  const label = CUSTOMER_EVENT_KINDS[kind]?.label ?? kind;
  const bits: string[] = [];
  if (typeof d.subject === "string") bits.push(d.subject);
  if (typeof d.field === "string") bits.push(`${d.field}${typeof d.source === "string" ? ` (${d.source})` : ""}`);
  if (Array.isArray(d.fields)) bits.push(d.fields.length ? (d.fields as string[]).join(", ") : "nothing was held");
  if (typeof d.service_type === "string") bits.push(d.service_type);
  else if (typeof d.action === "string") bits.push(d.action);
  if (typeof d.direction === "string") bits.push(d.direction.replace("_", " "));
  const cents = typeof d.settled_amount_cents === "number" ? d.settled_amount_cents : d.amount_cents;
  if (typeof cents === "number") bits.push(`$${(cents / 100).toFixed(2)}`);
  if (typeof d.refusal === "string") bits.push(d.refusal);
  return bits.length ? `${label}: ${bits.join(", ")}` : label;
}

function customerOf(r: Row, scope: Scope) {
  const ref = (r.customer_ref as string | null) ?? null;
  const appId = (r.app_id as string | null) ?? null;
  const id = ref ? customerPseudonym(appId, ref) : ((r.customer_key as string | null) ?? null);
  if (!id && !ref) return null;
  return { id, ...(scope.refs && ref ? { ref } : {}), kind: ref?.startsWith("consumer:") ? "consumer" : "app_customer" };
}

export type ActivityQuery = {
  app_id?: string;
  product_id?: string;
  customer?: string;
  customer_ref?: string;
  kinds?: string[];
  categories?: CustomerEventCategory[];
  actor_types?: CustomerActorType[];
  environment: Environment;
  from?: string;
  to?: string;
  cursor?: string;
  limit: number;
};

// The trail, newest first (created_at, then the order rows were written), paged by an opaque cursor.
export async function customerActivity(db: Q, scope: Scope, o: ActivityQuery) {
  const params: unknown[] = [...scope.params];
  let where = `(${scope.where})`;
  const add = (sql: (n: number) => string, ...values: unknown[]) => {
    where += sql(params.length + 1);
    params.push(...values);
  };
  const env = envSql(o.environment, params.length + 1);
  where += env.sql;
  params.push(...env.params);
  const who = await customerFilter(db, scope, o, params.length + 1);
  if (who) {
    where += who.sql;
    params.push(...who.params);
  }
  const kinds = [...(o.kinds ?? []), ...Object.entries(CUSTOMER_EVENT_KINDS).filter(([, v]) => o.categories?.includes(v.category)).map(([k]) => k)];
  if (o.kinds?.length || o.categories?.length) add((n) => ` AND e.kind = ANY($${n}::text[])`, kinds);
  if (o.actor_types?.length) add((n) => ` AND e.actor_type = ANY($${n}::text[])`, o.actor_types);
  if (o.from) add((n) => ` AND e.created_at >= $${n}::timestamptz`, o.from);
  if (o.to) add((n) => ` AND e.created_at < $${n}::timestamptz`, o.to);
  const after = dec<[string, number]>(o.cursor);
  if (o.cursor && !after) throw new CustomerScopeError("That cursor isn't one Mynt gave");
  if (after) add((n) => ` AND (e.created_at, e.seq) < ($${n}::timestamptz, $${n + 1}::bigint)`, after[0], after[1]);
  params.push(o.limit + 1);
  const { rows } = await db.query(
    `SELECT e.*, e.created_at::text AS at_text, e.app_id::text AS app_id, a.name AS app_name FROM ${T}.customer_events e LEFT JOIN ${T}.apps a ON a.id = e.app_id
     WHERE ${where} ORDER BY e.created_at DESC, e.seq DESC LIMIT $${params.length}`,
    params,
  );
  const page = (rows as Row[]).slice(0, o.limit);
  const names = await actorNames(db, page);
  const events = page.map((r) => {
    const kind = r.kind as string;
    const details = detailsOf(r.details);
    return {
      id: r.id as string,
      at: iso(r.created_at),
      kind,
      label: CUSTOMER_EVENT_KINDS[kind]?.label ?? kind,
      category: CUSTOMER_EVENT_KINDS[kind]?.category ?? null,
      environment: r.sandbox ? "sandbox" : "live",
      customer: customerOf(r, scope),
      app: r.app_id ? { id: r.app_id as string, name: (r.app_name as string | null) ?? null } : null,
      product_ids: (r.product_ids as string[]) ?? [],
      actor: actorOf(r, scope, names),
      record: { type: r.record_type as string, id: r.record_id as string },
      summary: summaryOf(kind, details),
      details,
    };
  });
  const last = page.at(-1);
  return { scope: scope.label, shows_references: scope.refs, events, next_cursor: rows.length > o.limit && last ? enc([last.at_text, Number(last.seq)]) : null };
}

const CUSTOMER_CAP = 5000;

// One row per customer in scope (an app's customer reference, or a consumer), newest activity first, with what the
// trail counts for them. Search: by pseudonym for everyone, and by the reference for those shown it.
export async function customerList(db: Q, scope: Scope, o: { environment: Environment; q?: string; from?: string; to?: string; cursor?: string; limit: number }) {
  const params: unknown[] = [...scope.params];
  let where = `(${scope.where}) AND e.customer_ref IS NOT NULL`;
  const env = envSql(o.environment, params.length + 1);
  where += env.sql;
  params.push(...env.params);
  if (o.from) (where += ` AND e.created_at >= $${params.length + 1}::timestamptz`), params.push(o.from);
  if (o.to) (where += ` AND e.created_at < $${params.length + 1}::timestamptz`), params.push(o.to);
  params.push(CUSTOMER_CAP + 1);
  const { rows } = await db.query(
    `SELECT e.app_id::text AS app_id, a.name AS app_name, e.customer_ref, min(e.created_at) AS first_seen, max(e.created_at) AS last_seen, count(*)::int AS events,
       bool_or(e.sandbox) AS any_sandbox, bool_or(NOT e.sandbox) AS any_live,
       (array_agg(e.kind ORDER BY e.created_at DESC, e.seq DESC))[1] AS last_kind,
       array_agg(DISTINCT array_to_string(e.product_ids, ',')) AS product_sets,
       count(DISTINCT e.record_id) FILTER (WHERE e.record_type = 'client_session')::int AS sessions,
       count(DISTINCT e.record_id) FILTER (WHERE e.record_type = 'handoff')::int AS handoffs,
       count(DISTINCT e.record_id) FILTER (WHERE e.record_type = 'money_movement')::int AS money_movements
     FROM ${T}.customer_events e LEFT JOIN ${T}.apps a ON a.id = e.app_id
     WHERE ${where}
     GROUP BY e.app_id, a.name, e.customer_ref ORDER BY max(e.created_at) DESC, e.app_id, e.customer_ref LIMIT $${params.length}`,
    params,
  );
  const truncated = rows.length > CUSTOMER_CAP;
  const q = o.q?.trim().toLowerCase() ?? "";
  const all = (rows as Row[]).slice(0, CUSTOMER_CAP).map((r) => {
    const ref = r.customer_ref as string;
    const appId = (r.app_id as string | null) ?? null;
    return {
      id: customerPseudonym(appId, ref),
      ...(scope.refs ? { ref } : {}),
      kind: ref.startsWith("consumer:") ? "consumer" : "app_customer",
      app: appId ? { id: appId, name: (r.app_name as string | null) ?? null } : null,
      environments: [...(r.any_live ? ["live"] : []), ...(r.any_sandbox ? ["sandbox"] : [])],
      product_ids: [...new Set((r.product_sets as string[]).flatMap((s) => (s ? s.split(",") : [])))].sort(),
      first_seen: iso(r.first_seen),
      last_seen: iso(r.last_seen),
      last_event: { kind: r.last_kind as string, label: CUSTOMER_EVENT_KINDS[r.last_kind as string]?.label ?? (r.last_kind as string) },
      events: r.events as number,
      sessions: r.sessions as number,
      handoffs: r.handoffs as number,
      money_movements: r.money_movements as number,
    };
  });
  // A customer nobody may be shown by name (no pseudonym, no reference) can't be listed: counted instead.
  const nameable = all.filter((c) => c.id || "ref" in c);
  const matched = q ? nameable.filter((c) => (c.id ?? "").toLowerCase().includes(q) || ("ref" in c && typeof c.ref === "string" && c.ref.toLowerCase().includes(q))) : nameable;
  const offset = dec<number>(o.cursor) ?? 0;
  const page = matched.slice(offset, offset + o.limit);
  return {
    scope: scope.label,
    shows_references: scope.refs,
    pseudonyms: { available: customerPseudonym("x", "x") !== null, reason: customerPseudonym("x", "x") === null ? PSEUDONYMS_UNAVAILABLE : null },
    unnamed_customers: all.length - nameable.length,
    total: matched.length,
    truncated,
    customers: page,
    next_cursor: offset + o.limit < matched.length ? enc(offset + o.limit) : null,
  };
}

// One customer: what the trail knows of them, and the latest state of each thing it's about: their products, consents
// (by product and purpose), hand-offs, money movements and services.
export async function customerDetail(db: Q, scope: Scope, o: { customer?: string; customer_ref?: string; environment: Environment }) {
  if (!o.customer && !o.customer_ref) throw new CustomerScopeError("Name the customer: customer (their pseudonym) or customer_ref (the app's own reference)");
  const params: unknown[] = [...scope.params];
  let where = `(${scope.where})`;
  const envFilter = envSql(o.environment, params.length + 1);
  where += envFilter.sql;
  params.push(...envFilter.params);
  const who = (await customerFilter(db, scope, o, params.length + 1))!;
  where += who.sql;
  params.push(...who.params);
  const { rows } = await db.query(
    `SELECT e.*, e.app_id::text AS app_id, a.name AS app_name FROM ${T}.customer_events e LEFT JOIN ${T}.apps a ON a.id = e.app_id WHERE ${where} ORDER BY e.created_at, e.seq`,
    params,
  );
  const all = rows as Row[];
  if (!all.length) return null;
  const first = all.find((r) => r.customer_ref) ?? all[0];
  const latest = (type: string) => {
    const by = new Map<string, Row[]>();
    for (const r of all.filter((x) => x.record_type === type)) by.set(r.record_id as string, [...(by.get(r.record_id as string) ?? []), r]);
    return [...by.entries()].map(([id, list]) => ({ id, first: list[0], last: list.at(-1)!, list }));
  };
  const products = new Map<string, { product_id: string; first_seen: string | null; last_seen: string | null; events: number; environments: Set<string> }>();
  for (const r of all)
    for (const p of (r.product_ids as string[]) ?? []) {
      const x = products.get(p) ?? { product_id: p, first_seen: iso(r.created_at), last_seen: null, events: 0, environments: new Set<string>() };
      x.last_seen = iso(r.created_at);
      x.events += 1;
      x.environments.add(r.sandbox ? "sandbox" : "live");
      products.set(p, x);
    }
  const consents = new Map<string, Row>();
  for (const r of all.filter((x) => x.kind === "consent_given" || x.kind === "consent_withdrawn")) {
    const d = r.details as Row;
    consents.set(`${r.sandbox}|${(r.product_ids as string[])[0]}|${d.subject}`, r);
  }
  const env = (r: Row) => (r.sandbox ? "sandbox" : "live");
  return {
    customer: customerOf(first, scope),
    app: first.app_id ? { id: first.app_id as string, name: (first.app_name as string | null) ?? null } : null,
    environments: [...new Set(all.map(env))],
    first_seen: iso(all[0].created_at),
    last_seen: iso(all.at(-1)!.created_at),
    events: all.length,
    products: [...products.values()].map((p) => ({ ...p, environments: [...p.environments] })),
    consents: [...consents.values()].map((r) => ({
      product_id: (r.product_ids as string[])[0] ?? null,
      purpose: (r.details as Row).subject as string,
      state: r.kind === "consent_given" ? "given" : "withdrawn",
      at: iso(r.created_at),
      environment: env(r),
      evidence_id: r.record_id as string,
    })),
    disclosures: all
      .filter((r) => r.kind === "disclosure_shown")
      .map((r) => ({ product_id: (r.product_ids as string[])[0] ?? null, document: (r.details as Row).subject as string, at: iso(r.created_at), environment: env(r), evidence_id: r.record_id as string })),
    handoffs: latest("handoff").map((h) => ({
      id: h.id,
      product_id: (h.first.product_ids as string[])[0] ?? null,
      action: ((h.first.details as Row).action as string) ?? null,
      status: (h.last.kind as string).replace("handoff_", ""),
      started_at: iso(h.first.created_at),
      resolved_at: h.last.kind === "handoff_started" ? null : iso(h.last.created_at),
      environment: env(h.first),
    })),
    money: latest("money_movement").map((m) => {
      const d = m.last.details as Row;
      const firstD = m.first.details as Row;
      return {
        id: m.id,
        product_id: (m.first.product_ids as string[])[0] ?? null,
        direction: (d.direction ?? firstD.direction ?? null) as string | null,
        amount_cents: (d.amount_cents ?? firstD.amount_cents ?? null) as number | null,
        settled_amount_cents: (d.settled_amount_cents ?? null) as number | null,
        status: (m.last.kind as string).replace("money_", ""),
        requested_at: iso(m.first.created_at),
        updated_at: iso(m.last.created_at),
        environment: env(m.first),
      };
    }),
    services: latest("vendor_action_run").map((s) => ({
      id: s.id,
      product_id: (s.first.product_ids as string[])[0] ?? null,
      service_type: ((s.first.details as Row).service_type as string) ?? null,
      action: ((s.first.details as Row).action as string) ?? null,
      status: (s.last.kind as string).replace("service_", ""),
      requested_at: iso(s.first.created_at),
      updated_at: iso(s.last.created_at),
      environment: env(s.first),
    })),
    enrollments: latest("enrollment").map((n) => ({ id: n.id, product_id: (n.first.product_ids as string[])[0] ?? null, status: n.last.kind === "enrollment_cancelled" ? "cancelled" : "active", enrolled_at: iso(n.first.created_at), updated_at: iso(n.last.created_at) })),
  };
}

// ---- tools ----

const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });
const fail = (error: string) => ({ ...json({ error }), isError: true });
const when = z.string().refine((v) => !Number.isNaN(Date.parse(v)), "A date (YYYY-MM-DD) or an ISO time");
const scopeInput = {
  app_id: z.string().optional().describe("One app's customers (its workspace owners and admins see the app's own references)"),
  product_id: z.string().optional().describe("One product's customers, across the apps that use it"),
};
const WHO =
  "The app's workspace owners and admins see their app's customers by the app's own reference; a product's own firm and its licence providers see them by pseudonym only (the ledger's keyed customer key, as list_money_movements shows it). Mynt admins have no access to end customers' data: the admin role grants nothing here, and an admin who isn't one of these parties in their own right is refused.";

export function registerCustomerTools(server: McpServer, store: Store, user: User, roles: CustomerRoles) {
  const guard = async <T>(f: () => Promise<T>) => {
    try {
      return json(await f());
    } catch (e) {
      if (e instanceof CustomerScopeError) return fail(e.message);
      throw e;
    }
  };

  server.registerTool(
    "list_customers",
    {
      title: "Customers",
      description: `The end customers of an app or a product, newest activity first: one row per customer with the environments they're in, the products they used, when they were first and last seen, their latest event and how many sessions, hand-offs and money movements the trail holds for them. A consumer enrolled directly is a customer of the product. ${WHO} q searches by pseudonym (and reference, for those shown it). Page with next_cursor.`,
      inputSchema: {
        ...scopeInput,
        environment: z.enum(ENVIRONMENTS).default("all"),
        q: z.string().max(100).optional(),
        from: when.optional().describe("Active at or after this time"),
        to: when.optional().describe("Active before this time"),
        cursor: z.string().optional(),
        limit: z.number().int().min(1).max(500).default(100),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ app_id, product_id, ...o }) => guard(async () => customerList(store.db, await customerScope(store, user, roles, { app_id, product_id }), o)),
  );

  server.registerTool(
    "list_customer_activity",
    {
      title: "Customers' audit trail",
      description: `What happened to an app's or a product's end customers, newest first, as Mynt recorded it in the same transaction as the action: client sessions, disclosures, consent given and withdrawn, data stored and erased (field names only, never values), hand-offs and how they ended, vendors' services (identity checks, quotes, transfers) and their results, partners' identity verifications, ramp links, money movements requested to settled, and consumers' enrolments. Each event: when, what, who or which system (app key, the customer's session, a vendor or partner, a developer, the product's firm, a Mynt admin, Mynt), the environment, the customer, and the record that evidences it. ${WHO} Filter by customer, kind or category, actor, environment and dates. Page with next_cursor.`,
      inputSchema: {
        ...scopeInput,
        customer: z.string().max(100).optional().describe("One customer, by pseudonym"),
        customer_ref: z.string().max(100).optional().describe("One customer, by the app's own reference (the app's owners and admins only)"),
        kinds: z.array(z.enum(CUSTOMER_EVENT_KIND_IDS)).max(40).optional(),
        categories: z.array(z.enum(CUSTOMER_EVENT_CATEGORIES)).max(10).optional(),
        actor_types: z.array(z.enum(CUSTOMER_ACTOR_TYPES)).max(10).optional(),
        environment: z.enum(ENVIRONMENTS).default("all"),
        from: when.optional(),
        to: when.optional().describe("Before this time"),
        cursor: z.string().optional(),
        limit: z.number().int().min(1).max(500).default(50),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ app_id, product_id, ...o }) => guard(async () => customerActivity(store.db, await customerScope(store, user, roles, { app_id, product_id }), { app_id, product_id, ...o })),
  );

  server.registerTool(
    "get_customer",
    {
      title: "One customer",
      description: `One end customer of an app or a product: when first and last seen, in which environments, and the latest state of what the trail holds for them: products, consents (by product and purpose, with the evidence), disclosures shown, hand-offs, vendors' services, money movements and enrolments. Their full trail is list_customer_activity with customer. ${WHO}`,
      inputSchema: {
        ...scopeInput,
        customer: z.string().max(100).optional().describe("The customer's pseudonym"),
        customer_ref: z.string().max(100).optional().describe("The app's own reference (the app's owners and admins only)"),
        environment: z.enum(ENVIRONMENTS).default("all"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ app_id, product_id, ...o }) =>
      guard(async () => {
        const found = await customerDetail(store.db, await customerScope(store, user, roles, { app_id, product_id }), o);
        if (!found) throw new CustomerScopeError("No such customer in what you may see");
        return found;
      }),
  );
}
