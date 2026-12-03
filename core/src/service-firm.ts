import type { Db } from "./db.js";
import { effectiveRoles, type Role } from "./store.js";

// Which firm offers a service built on Mynt (services.ts).
//
// Services work like apps until they are listed. Anyone who builds apps creates a service in a workspace they own or
// run, builds it, puts it online and has Mynt test it in Idea and Staging, with no firm and no vendor role. Its draft
// offering then has no firm (vendor_offerings.entity_id is NULL; the table's checks refuse a listed offering, or one
// with standard terms, without one).
//
// The firm is the one the workspace's owner belongs to: firms are added by hand, so a Mynt admin adds the owner to
// theirs (the usual firm membership, with the vendor role for whoever lists it). Mynt attaches it to the offering the
// first time it sees one (creating the service, reading it, putting it online, or listing it), and from then on the
// service is that firm's: its standard terms, its licences, its subscribers. When the owners belong to several firms,
// the service's creator's firm is the one if the creator is an owner; otherwise Mynt can't tell and says so.
//
// Listing (Production) needs the firm and someone at it with the vendor role who owns or runs the workspace.

const T = "financial_products";
type Q = Pick<Db, "query">;

export interface ServiceFirm {
  // The firm that offers it, or would once attached; null when there is none (or no single one).
  entity_id: string | null;
  name: string | null;
  status: string | null;
  // Whether the offering records it already.
  attached: boolean;
  // Firms the workspace's owners belong to, when there is more than one and Mynt can't tell which.
  ambiguous: { id: string; name: string }[];
}

/** The firm that offers (or would offer) the service `appId`, from its offering, else its workspace's owners. */
export async function serviceFirm(q: Q, appId: string): Promise<ServiceFirm> {
  const o = (await q.query(`SELECT o.entity_id::text AS entity_id, e.name, e.status FROM ${T}.vendor_offerings o LEFT JOIN ${T}.entities e ON e.id = o.entity_id WHERE o.app_id = $1`, [appId])).rows[0];
  if (o?.entity_id) return { entity_id: o.entity_id as string, name: (o.name as string | null) ?? null, status: (o.status as string | null) ?? null, attached: true, ambiguous: [] };
  const app = (await q.query(`SELECT owner_id::text AS owner_id, workspace_id::text AS workspace_id FROM ${T}.apps WHERE id = $1`, [appId])).rows[0];
  if (!app) return { entity_id: null, name: null, status: null, attached: false, ambiguous: [] };
  // The workspace's owners (or, for a service in no workspace, its creator), and the firm each belongs to.
  const owners = (
    await q.query(
      app.workspace_id
        ? `SELECT u.id::text AS user_id, e.id::text AS entity_id, e.name, e.status FROM ${T}.workspace_members m JOIN ${T}.users u ON u.id = m.user_id JOIN ${T}.entities e ON e.id = u.entity_id
            WHERE m.workspace_id::text = $1 AND m.role = 'owner' ORDER BY e.name, e.id`
        : `SELECT u.id::text AS user_id, e.id::text AS entity_id, e.name, e.status FROM ${T}.users u JOIN ${T}.entities e ON e.id = u.entity_id WHERE u.id::text = $1`,
      [app.workspace_id ?? app.owner_id],
    )
  ).rows as { user_id: string; entity_id: string; name: string; status: string }[];
  const firms = [...new Map(owners.map((r) => [r.entity_id, r])).values()];
  const pick = firms.length === 1 ? firms[0] : owners.find((r) => r.user_id === app.owner_id);
  if (pick) return { entity_id: pick.entity_id, name: pick.name, status: pick.status, attached: false, ambiguous: [] };
  return { entity_id: null, name: null, status: null, attached: false, ambiguous: firms.map((f) => ({ id: f.entity_id, name: f.name })) };
}

/**
 * Records the firm on the service's offering when it has none yet and one can be told. Returns the firm. retest: false
 * when listing, whose own licence check stands in for the fresh test.
 */
export async function attachServiceFirm(q: Q, appId: string, opts: { retest?: boolean } = {}): Promise<ServiceFirm> {
  const firm = await serviceFirm(q, appId);
  if (firm.attached || !firm.entity_id) return firm;
  // A pass that didn't count a licence (there was no firm to hold one) is run again for a service type that needs
  // one: until then the service isn't open to sandbox subscriptions, as for any offering whose licence is missing.
  const updated = await q.query(
    `UPDATE ${T}.vendor_offerings o SET entity_id = $2, updated_at = now(),
            status = CASE WHEN $3::boolean AND o.status = 'conformance_passed' AND cardinality(t.vendor_licences) > 0 THEN 'draft' ELSE o.status END
       FROM ${T}.service_types t WHERE o.app_id = $1 AND o.entity_id IS NULL AND t.region = o.region AND t.key = o.service_type RETURNING o.id`,
    [appId, firm.entity_id, opts.retest !== false],
  );
  return updated.rows.length ? { ...firm, attached: true } : serviceFirm(q, appId);
}

/** The people at `entityId` who own or run the service's workspace (its creator, in none) and hold the vendor role. */
export async function vendorsAtFirm(q: Q, appId: string, entityId: string): Promise<{ id: string; name: string | null }[]> {
  const app = (await q.query(`SELECT owner_id::text AS owner_id, workspace_id::text AS workspace_id FROM ${T}.apps WHERE id = $1`, [appId])).rows[0];
  if (!app) return [];
  const rows = (
    await q.query(
      app.workspace_id
        ? `SELECT u.id::text AS id, u.name, u.roles FROM ${T}.workspace_members m JOIN ${T}.users u ON u.id = m.user_id
            WHERE m.workspace_id::text = $1 AND m.role IN ('owner', 'admin') AND u.entity_id::text = $2 ORDER BY u.name, u.id`
        : `SELECT u.id::text AS id, u.name, u.roles FROM ${T}.users u WHERE u.id::text = $1 AND u.entity_id::text = $2`,
      [app.workspace_id ?? app.owner_id, entityId],
    )
  ).rows as { id: string; name: string | null; roles: Role[] }[];
  // The vendor role as Mynt applies it everywhere: granted, or included in another (a Mynt admin's).
  return rows.filter((r) => effectiveRoles(r.roles ?? []).includes("vendor")).map((r) => ({ id: r.id, name: r.name }));
}

/** "Offered by a firm" and "Vendor role at that firm", as what is missing and who fixes it; nothing when both hold. */
export async function listingFirmGaps(q: Q, appId: string): Promise<{ firm: ServiceFirm; vendors: { id: string; name: string | null }[]; firm_gap: string | null; vendor_gap: string | null }> {
  const firm = await serviceFirm(q, appId);
  const firm_gap = firm.entity_id
    ? firm.status && firm.status !== "active"
      ? `${firm.name} isn't active at Mynt (${firm.status}). A Mynt admin makes it active again`
      : null
    : firm.ambiguous.length
      ? `The workspace's owners belong to different firms (${firm.ambiguous.map((f) => f.name).join(", ")}) and the service's creator isn't an owner at one of them, so Mynt can't tell which firm offers it. Make its creator an owner of the workspace, or ask a Mynt admin to sort out the owners' firms`
      : "No firm offers it yet: listing it is an agreement between a firm and the app teams that subscribe. A Mynt admin adds the workspace's owner to their firm (firms are added by hand); Mynt attaches the service to it";
  const vendors = firm.entity_id ? await vendorsAtFirm(q, appId, firm.entity_id) : [];
  const vendor_gap = !firm.entity_id
    ? "Waits for a firm to offer it"
    : vendors.length
      ? null
      : `Nobody who owns or runs this workspace at ${firm.name} holds the vendor role. A Mynt admin gives it to one of them`;
  return { firm, vendors, firm_gap, vendor_gap };
}
