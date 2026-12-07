import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { notBenchmark } from "./benchmark-marker.js";
import type { Db } from "./db.js";
import { entityAccess, EXPIRING_DAYS, STATUS_SQL } from "./entity-drive.js";
import { OBLIGATION_FREQUENCIES } from "./entity-drive-schema.js";
import type { Store, User } from "./store.js";

// The secretarial obligations of a registered company: its corporate housekeeping (reports and taxes to the state it's
// formed in, its registered agent, board and shareholder meetings and their minutes, its statutory registers,
// beneficial-ownership reporting where it applies, appointing its auditor, the corporate side of renewing a licence),
// kept as a calendar per legal entity, with the evidence for each in the entity's drive (entity-drive.ts).
//
// This is NOT the compliance of the entity's financial products. That stays where it is and never reads from here:
// the regulatory model and its licence GRC (regulatory.ts, regime.ts), licences and sponsorships, the workspace's
// product obligations (workspace-compliance.ts), disclosures, promotion checks (promotions.ts) and agreement audits.
// An overdue secretarial obligation shows in the workspace's attention list and in ops_status, and never blocks a
// product's or an app's promotion (a later decision may change that; it's said in docs/reference/entities.md).
//
// Mynt states no statutory facts. The TYPES come from a catalogue Mynt owns (schemas/entity-drive/
// secretarial-obligation-types.json, generic templates naming no state, statute, fee or deadline), which admins
// extend (add_secretarial_obligation_type). An entity's obligations are instances of a type with the entity's own facts:
// the authority, the jurisdiction, how often, its due-date rule in its own words and the real next due date.
//
// Status, worked out each time from the row (never stored): not_applicable when the entity says so; overdue when
// the next due date has passed; due within 30 days of it; done when it has no next due date and has been done; else
// upcoming. Marking one done records when, the evidence (documents in the entity's drive) and a note, and moves the
// next due date on by its frequency (once and as-needed ones have none after that).

const T = "financial_products";
const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });
const fail = (error: string) => ({ ...json({ error }), isError: true });
type Row = Record<string, unknown>;
const iso = (v: unknown) => (v == null ? null : new Date(v as string).toISOString());
const day = (v: unknown) => (v == null ? null : typeof v === "string" ? v.slice(0, 10) : new Date(v as Date).toISOString().slice(0, 10));
const today = () => new Date().toISOString().slice(0, 10);
const UUID = z.string().uuid();
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "A date as YYYY-MM-DD");
const FREQUENCY = z.enum(OBLIGATION_FREQUENCIES);
export const OBLIGATION_STATUSES = ["upcoming", "due", "overdue", "done", "not_applicable"] as const;
export type ObligationStatus = (typeof OBLIGATION_STATUSES)[number];
const MONTHS: Partial<Record<(typeof OBLIGATION_FREQUENCIES)[number], number>> = { monthly: 1, quarterly: 3, semiannual: 6, annual: 12, biennial: 24 };

type ObligationType = { id: string; name: string; description: string; category: string; default_frequency: (typeof OBLIGATION_FREQUENCIES)[number]; authority_hint: string };
const CATALOGUE_FILE = fileURLToPath(new URL("../schemas/entity-drive/secretarial-obligation-types.json", import.meta.url));
const CATALOGUE = JSON.parse(readFileSync(CATALOGUE_FILE, "utf8")) as { version: number; types: ObligationType[] };
export const SEED_OBLIGATION_TYPES: readonly ObligationType[] = CATALOGUE.types;

/** The catalogue: Mynt's seed types, then those admins added (retired ones only when asked). */
export async function obligationTypes(db: Pick<Db, "query">, includeRetired = false) {
  const seed = SEED_OBLIGATION_TYPES.map((t) => ({ ...t, source: "mynt" as const, retired_at: null as string | null }));
  const { rows } = await db.query(`SELECT * FROM ${T}.secretarial_obligation_types WHERE $1 OR retired_at IS NULL ORDER BY added_at`, [includeRetired]);
  return [
    ...seed,
    ...rows.map((r) => ({
      id: r.id as string,
      name: r.name as string,
      description: r.description as string,
      category: r.category as string,
      default_frequency: r.default_frequency as ObligationType["default_frequency"],
      authority_hint: r.authority_hint as string,
      source: "admin" as const,
      retired_at: iso(r.retired_at),
    })),
  ];
}

/** The next due date after one done on `doneOn` that was due on `due` (null: none set), by frequency. */
export function nextDueAfter(frequency: string, due: string | null, doneOn: string): string | null {
  const months = MONTHS[frequency as keyof typeof MONTHS];
  if (!months) return null;
  const add = (d: string) => {
    const [y, m, dd] = d.split("-").map(Number);
    const t = new Date(Date.UTC(y, m - 1 + months, 1));
    const last = new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth() + 1, 0)).getUTCDate();
    return new Date(Date.UTC(t.getUTCFullYear(), t.getUTCMonth(), Math.min(dd, last))).toISOString().slice(0, 10);
  };
  let next = add(due ?? doneOn);
  for (let i = 0; next <= doneOn && i < 1000; i++) next = add(next);
  return next;
}

const SELECT = `SELECT o.*, ${STATUS_SQL("o")} AS status, u.name AS responsible_name,
    (SELECT row_to_json(c) FROM (SELECT c.done_on, c.due_on, c.note, c.evidence_file_ids, c.recorded_at, ru.name AS recorded_by FROM ${T}.secretarial_completions c LEFT JOIN ${T}.users ru ON ru.id = c.recorded_by
       WHERE c.obligation_id = o.id ORDER BY c.done_on DESC, c.recorded_at DESC LIMIT 1) c) AS last_done
  FROM ${T}.secretarial_obligations o LEFT JOIN ${T}.users u ON u.id = o.responsible_user_id`;

async function evidenceOf(db: Pick<Db, "query">, obligationIds: string[]) {
  if (!obligationIds.length) return new Map<string, { file_id: string; name: string; version: number; deleted: boolean; via: "linked" | "completion" }[]>();
  const { rows } = await db.query(
    `SELECT f.obligation_id::text AS obligation_id, f.id::text AS file_id, f.name, f.current_version, f.deleted_at, 'linked' AS via FROM ${T}.entity_files f WHERE f.obligation_id = ANY($1::uuid[])
     UNION
     SELECT c.obligation_id::text, f.id::text, f.name, f.current_version, f.deleted_at, 'completion' FROM ${T}.secretarial_completions c JOIN ${T}.entity_files f ON f.id = ANY(c.evidence_file_ids)
      WHERE c.obligation_id = ANY($1::uuid[])`,
    [obligationIds],
  );
  const out = new Map<string, { file_id: string; name: string; version: number; deleted: boolean; via: "linked" | "completion" }[]>();
  for (const r of rows) {
    const list = out.get(r.obligation_id as string) ?? [];
    if (!list.some((e) => e.file_id === r.file_id)) list.push({ file_id: r.file_id as string, name: r.name as string, version: Number(r.current_version), deleted: r.deleted_at != null, via: r.via as "linked" | "completion" });
    out.set(r.obligation_id as string, list);
  }
  return out;
}

const toObligation = (r: Row, types: Map<string, { name: string; category: string }>, evidence: { file_id: string; name: string; version: number; deleted: boolean; via: string }[]) => {
  const last = (r.last_done ?? null) as Row | null;
  const t = types.get(r.type_id as string);
  return {
    id: r.id as string,
    entity_id: r.entity_id as string,
    type: { id: r.type_id as string, name: t?.name ?? String(r.type_id), category: t?.category ?? "other" },
    title: r.title as string,
    authority: (r.authority as string | null) ?? null,
    jurisdiction: (r.jurisdiction as string | null) ?? null,
    frequency: r.frequency as string,
    due_rule: (r.due_rule as string | null) ?? null,
    next_due: day(r.next_due),
    status: r.status as ObligationStatus,
    responsible: r.responsible_user_id ? { user_id: r.responsible_user_id as string, name: (r.responsible_name as string | null) ?? null } : null,
    notes: (r.notes as string | null) ?? null,
    last_done: last ? { done_on: day(last.done_on), due_on: day(last.due_on), note: (last.note as string | null) ?? null, evidence_files: ((last.evidence_file_ids as string[] | null) ?? []).length, recorded_by: (last.recorded_by as string | null) ?? null, recorded_at: iso(last.recorded_at) } : null,
    evidence,
    created_at: iso(r.created_at),
    updated_at: iso(r.updated_at),
  };
};
export type SecretarialObligation = ReturnType<typeof toObligation>;

export async function listObligations(db: Pick<Db, "query">, entityId: string, status?: ObligationStatus): Promise<SecretarialObligation[]> {
  const { rows } = await db.query(`${SELECT} WHERE o.entity_id = $1 AND o.retired_at IS NULL ORDER BY o.next_due NULLS LAST, o.title`, [entityId]);
  const types = new Map((await obligationTypes(db, true)).map((t) => [t.id, t]));
  const ev = await evidenceOf(db, rows.map((r) => r.id as string));
  return rows.map((r) => toObligation(r, types, ev.get(r.id as string) ?? [])).filter((o) => !status || o.status === status);
}

async function getObligation(db: Pick<Db, "query">, entityId: string, id: string): Promise<SecretarialObligation | undefined> {
  if (!UUID.safeParse(id).success) return undefined;
  const r = (await db.query(`${SELECT} WHERE o.id = $1 AND o.entity_id = $2 AND o.retired_at IS NULL`, [id, entityId])).rows[0];
  if (!r) return undefined;
  const types = new Map((await obligationTypes(db, true)).map((t) => [t.id, t]));
  return toObligation(r, types, (await evidenceOf(db, [id])).get(id) ?? []);
}

// Someone responsible for an obligation must be able to read the entity: a member of it, or an owner or admin of a
// workspace linked to it.
async function canBeResponsible(db: Pick<Db, "query">, entityId: string, userId: string): Promise<boolean> {
  const { rows } = await db.query(
    `SELECT 1 FROM ${T}.users u WHERE u.id = $2 AND (u.entity_id = $1 OR EXISTS (
       SELECT 1 FROM ${T}.workspace_entities we JOIN ${T}.workspace_members m ON m.workspace_id = we.workspace_id AND m.role IN ('owner', 'admin') WHERE we.entity_id = $1 AND m.user_id = u.id))`,
    [entityId, userId],
  );
  return rows.length > 0;
}

// ---- attention and operations ----

/** Secretarial obligations overdue or due within 30 days, for the entities linked to a workspace that the caller reads. */
export async function secretarialAttention(store: Store, user: User, workspaceId: string) {
  const { rows } = await store.db.query(`SELECT we.entity_id::text AS entity_id, e.name FROM ${T}.workspace_entities we JOIN ${T}.entities e ON e.id = we.entity_id WHERE we.workspace_id::text = $1`, [workspaceId]);
  const items = [];
  for (const e of rows) {
    const a = await entityAccess(store, user, e.entity_id as string);
    if (!a?.read) continue;
    for (const o of await listObligations(store.db, e.entity_id as string)) {
      if (o.status !== "overdue" && o.status !== "due") continue;
      items.push({
        id: `secretarial_${o.status}:${o.id}`,
        kind: o.status === "overdue" ? "secretarial_overdue" : "secretarial_due",
        severity: (o.status === "overdue" ? "high" : "medium") as "high" | "medium",
        title: `${e.name}: ${o.title} ${o.status === "overdue" ? `was due on ${o.next_due}` : `is due on ${o.next_due}`}`,
        detail: `A secretarial obligation of the entity (${o.authority ?? "authority not filled in"}${o.responsible?.name ? `; ${o.responsible.name} is responsible` : "; nobody is named responsible"}). It doesn't affect its products' compliance or promotion; mark it done with its evidence`,
        href: `/settings/entities/${e.entity_id}?tab=secretarial`,
        at: `${o.next_due}T00:00:00.000Z`,
      });
    }
  }
  return items;
}

/** Overdue secretarial obligations across Mynt, for ops_status (benchmark firms left out). */
export async function overdueSecretarial(db: Pick<Db, "query">) {
  const { rows } = await db.query(
    `SELECT e.id::text AS entity_id, e.name, count(*)::int AS overdue, min(o.next_due) AS oldest FROM ${T}.secretarial_obligations o JOIN ${T}.entities e ON e.id = o.entity_id
      WHERE o.retired_at IS NULL AND NOT o.not_applicable AND o.next_due < current_date AND ${notBenchmark("e")} GROUP BY e.id, e.name ORDER BY min(o.next_due) LIMIT 50`,
  );
  return { count: rows.reduce((n, r) => n + Number(r.overdue), 0), entities: rows.map((r) => ({ entity_id: r.entity_id as string, name: r.name as string, overdue: Number(r.overdue), oldest_due: day(r.oldest) })) };
}

export function registerSecretarialTools(server: McpServer, store: Store, user: User, o: { admin: boolean }) {
  const db = store.db;
  const access = (entityId: string) => entityAccess(store, user, entityId);
  const NOT_FOUND = (id: string) => `No entity you can see with id '${id}'`;

  server.registerTool(
    "list_secretarial_obligation_types",
    {
      title: "Secretarial obligation types",
      description:
        "Mynt's catalogue of secretarial obligation types: generic templates of a registered company's corporate housekeeping (annual report to the state of incorporation, franchise tax, registered agent, board and shareholder meetings, minutes, statutory registers, beneficial-ownership reporting where applicable, auditor appointment, licence renewal as a corporate event, …), each with its usual frequency. They state no law: the entity fills in the authority, jurisdiction, due-date rule and dates. Seeded from schemas/entity-drive/secretarial-obligation-types.json; admins add more.",
      inputSchema: { include_retired: z.boolean().default(false) },
      annotations: { readOnlyHint: true },
    },
    async ({ include_retired }) => json({ seed_version: CATALOGUE.version, frequencies: OBLIGATION_FREQUENCIES, types: await obligationTypes(db, include_retired && o.admin) }),
  );

  if (o.admin) {
    server.registerTool(
      "add_secretarial_obligation_type",
      {
        title: "Add a secretarial obligation type",
        description:
          "Admin: adds a type to the secretarial catalogue, as a generic template (no state, statute, fee or deadline: those are each entity's to fill in). Its id can't be one Mynt's seed uses. Audited.",
        inputSchema: {
          id: z.string().regex(/^[a-z][a-z0-9_]{2,60}$/),
          name: z.string().trim().min(3).max(200),
          description: z.string().trim().max(2000).default(""),
          category: z.enum(["state_filings", "governance", "registers", "audit", "licences", "other"]).default("other"),
          default_frequency: FREQUENCY,
          authority_hint: z.string().trim().max(300).default("Entity to fill"),
        },
      },
      async (t) => {
        if (SEED_OBLIGATION_TYPES.some((s) => s.id === t.id)) return fail(`'${t.id}' is one of Mynt's seed types`);
        const r = await db.query(
          `INSERT INTO ${T}.secretarial_obligation_types (id, name, description, category, default_frequency, authority_hint, added_by) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT DO NOTHING RETURNING id`,
          [t.id, t.name, t.description, t.category, t.default_frequency, t.authority_hint, user.id],
        );
        if (!r.rows.length) return fail(`There is already a type '${t.id}'`);
        await store.audit(user.id, "add_secretarial_obligation_type", t.id, { name: t.name, default_frequency: t.default_frequency });
        return json({ added: true, type: t });
      },
    );
    server.registerTool(
      "retire_secretarial_obligation_type",
      {
        title: "Retire a secretarial obligation type",
        description: "Admin: stops offering a type admins added (Mynt's seed types stay). Entities' obligations already made from it keep it. Audited.",
        inputSchema: { id: z.string() },
        annotations: { destructiveHint: true },
      },
      async ({ id }) => {
        const r = await db.query(`UPDATE ${T}.secretarial_obligation_types SET retired_at = now() WHERE id = $1 AND retired_at IS NULL RETURNING id`, [id]);
        if (!r.rows.length) return fail(SEED_OBLIGATION_TYPES.some((s) => s.id === id) ? "Mynt's seed types can't be retired" : `No type '${id}' to retire`);
        await store.audit(user.id, "retire_secretarial_obligation_type", id, {});
        return json({ retired: true, id });
      },
    );
  }

  server.registerTool(
    "list_secretarial_obligations",
    {
      title: "A legal entity's secretarial calendar",
      description:
        "A legal entity's secretarial obligations (its corporate housekeeping, kept apart from its products' compliance), soonest due first: each with what it is (its type), the authority and jurisdiction, how often, the due-date rule in the entity's words, the next due date, its status (upcoming, due within 30 days, overdue, done, not applicable), who's responsible, when it was last done, and its evidence (documents in the entity's drive). Readers of the entity; sponsors don't see it. Totals by status come with it.",
      inputSchema: { entity_id: UUID, status: z.enum(OBLIGATION_STATUSES).optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ entity_id, status }) => {
      const a = await access(entity_id);
      if (!a?.read) return fail(NOT_FOUND(entity_id));
      const all = await listObligations(db, entity_id);
      const totals = Object.fromEntries(OBLIGATION_STATUSES.map((s) => [s, all.filter((x) => x.status === s).length]));
      return json({ entity_id, due_window_days: EXPIRING_DAYS, totals, obligations: status ? all.filter((x) => x.status === status) : all, you: { write: a.write } });
    },
  );

  server.registerTool(
    "add_secretarial_obligation",
    {
      title: "Add a secretarial obligation",
      description:
        "Adds an obligation to a legal entity's secretarial calendar from a type in the catalogue, with the entity's own facts: a title (the type's name when left out), the authority, the jurisdiction, how often (the type's usual one when left out), the due-date rule in your words, the next due date, and who's responsible (a member of the entity, or an owner or admin of a workspace linked to it). Mynt fills in no statutory fact for you. Owners and admins of a workspace linked to the entity. Audited.",
      inputSchema: {
        entity_id: UUID,
        type_id: z.string(),
        title: z.string().trim().min(3).max(200).optional(),
        authority: z.string().trim().max(200).optional(),
        jurisdiction: z.string().trim().max(100).optional(),
        frequency: FREQUENCY.optional(),
        due_rule: z.string().trim().max(500).optional().describe("When it falls due, in the entity's own words"),
        next_due: DATE.optional(),
        responsible_user_id: UUID.optional(),
        notes: z.string().trim().max(2000).optional(),
      },
    },
    async (i) => {
      const a = await access(i.entity_id);
      if (!a?.read) return fail(NOT_FOUND(i.entity_id));
      if (!a.write) return fail("Only the owners and admins of a workspace linked to this entity keep its secretarial calendar");
      const type = (await obligationTypes(db)).find((t) => t.id === i.type_id);
      if (!type) return fail(`No obligation type '${i.type_id}' (list_secretarial_obligation_types)`);
      if (i.responsible_user_id && !(await canBeResponsible(db, i.entity_id, i.responsible_user_id))) return fail("Whoever is responsible must be a member of the entity, or an owner or admin of a workspace linked to it");
      const id = randomUUID();
      const frequency = i.frequency ?? type.default_frequency;
      await db.query(
        `INSERT INTO ${T}.secretarial_obligations (id, entity_id, type_id, title, authority, jurisdiction, frequency, due_rule, next_due, responsible_user_id, notes, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [id, i.entity_id, type.id, i.title ?? type.name, i.authority ?? null, i.jurisdiction ?? null, frequency, i.due_rule ?? null, i.next_due ?? null, i.responsible_user_id ?? null, i.notes ?? null, user.id],
      );
      await store.audit(user.id, "add_secretarial_obligation", id, { entity_id: i.entity_id, type_id: type.id, title: i.title ?? type.name, next_due: i.next_due ?? null });
      return json({ added: true, obligation: await getObligation(db, i.entity_id, id) });
    },
  );

  server.registerTool(
    "update_secretarial_obligation",
    {
      title: "Change a secretarial obligation",
      description:
        "Changes an obligation on a legal entity's secretarial calendar: its title, authority, jurisdiction, frequency, due-date rule, next due date, who's responsible or notes (null clears one), marks it not applicable (or applicable again), or retires it (retire: true; it leaves the calendar, its history stays). Owners and admins of a workspace linked to the entity. Audited, old to new.",
      inputSchema: {
        entity_id: UUID,
        obligation_id: UUID,
        title: z.string().trim().min(3).max(200).optional(),
        authority: z.string().trim().max(200).nullable().optional(),
        jurisdiction: z.string().trim().max(100).nullable().optional(),
        frequency: FREQUENCY.optional(),
        due_rule: z.string().trim().max(500).nullable().optional(),
        next_due: DATE.nullable().optional(),
        responsible_user_id: UUID.nullable().optional(),
        notes: z.string().trim().max(2000).nullable().optional(),
        not_applicable: z.boolean().optional(),
        retire: z.boolean().optional(),
      },
    },
    async ({ entity_id, obligation_id, retire, ...patch }) => {
      const a = await access(entity_id);
      if (!a?.read) return fail(NOT_FOUND(entity_id));
      if (!a.write) return fail("Only the owners and admins of a workspace linked to this entity keep its secretarial calendar");
      const row = (await db.query(`SELECT * FROM ${T}.secretarial_obligations WHERE id = $1 AND entity_id = $2 AND retired_at IS NULL`, [obligation_id, entity_id])).rows[0];
      if (!row) return fail(`No obligation with id '${obligation_id}' on this entity's calendar`);
      if (patch.responsible_user_id && !(await canBeResponsible(db, entity_id, patch.responsible_user_id))) return fail("Whoever is responsible must be a member of the entity, or an owner or admin of a workspace linked to it");
      if (retire) {
        await db.query(`UPDATE ${T}.secretarial_obligations SET retired_at = now(), updated_at = now() WHERE id = $1`, [obligation_id]);
        await store.audit(user.id, "update_secretarial_obligation", obligation_id, { entity_id, retired: true, title: row.title });
        return json({ retired: true, obligation_id });
      }
      const FIELDS = ["title", "authority", "jurisdiction", "frequency", "due_rule", "next_due", "responsible_user_id", "notes", "not_applicable"] as const;
      const before = (k: string) => (k === "next_due" ? day(row.next_due) : (row[k] ?? null));
      const changes: Record<string, { from: unknown; to: unknown }> = {};
      for (const k of FIELDS) {
        const v = (patch as Record<string, unknown>)[k];
        if (v === undefined || v === before(k)) continue;
        changes[k] = { from: before(k), to: v };
      }
      if (!Object.keys(changes).length) return json({ updated: false, reason: "Nothing changed" });
      const sets = Object.keys(changes).map((k, n) => `${k} = $${n + 2}`);
      await db.query(`UPDATE ${T}.secretarial_obligations SET ${sets.join(", ")}, updated_at = now() WHERE id = $1`, [obligation_id, ...Object.values(changes).map((c) => c.to)]);
      await store.audit(user.id, "update_secretarial_obligation", obligation_id, { entity_id, changes });
      return json({ updated: true, obligation: await getObligation(db, entity_id, obligation_id) });
    },
  );

  server.registerTool(
    "mark_secretarial_obligation_done",
    {
      title: "Mark a secretarial obligation done",
      description:
        "Records that an obligation was done: when (done_on, today when left out), the evidence (documents in the same entity's drive; each one not linked to an obligation yet is linked to this one) and a note. Its next due date moves on by its frequency (from the date it was due, past done_on), or to next_due when you give one; a once or as-needed obligation has none after that and shows as done. Owners and admins of a workspace linked to the entity. Audited.",
      inputSchema: {
        entity_id: UUID,
        obligation_id: UUID,
        done_on: DATE.optional(),
        evidence_file_ids: z.array(UUID).max(20).default([]),
        note: z.string().trim().max(2000).optional(),
        next_due: DATE.nullable().optional().describe("The next due date, when it isn't the frequency's (null: none)"),
      },
    },
    async ({ entity_id, obligation_id, done_on, evidence_file_ids, note, next_due }) => {
      const a = await access(entity_id);
      if (!a?.read) return fail(NOT_FOUND(entity_id));
      if (!a.write) return fail("Only the owners and admins of a workspace linked to this entity keep its secretarial calendar");
      const row = (await db.query(`SELECT * FROM ${T}.secretarial_obligations WHERE id = $1 AND entity_id = $2 AND retired_at IS NULL`, [obligation_id, entity_id])).rows[0];
      if (!row) return fail(`No obligation with id '${obligation_id}' on this entity's calendar`);
      if (row.not_applicable) return fail("It's marked not applicable: mark it applicable first");
      const done = done_on ?? today();
      if (done > today()) return fail("done_on can't be in the future");
      const ids = [...new Set(evidence_file_ids)];
      if (ids.length) {
        const ok = (await db.query(`SELECT id::text AS id FROM ${T}.entity_files WHERE id = ANY($1::uuid[]) AND entity_id = $2 AND deleted_at IS NULL`, [ids, entity_id])).rows.map((r) => r.id as string);
        const missing = ids.filter((x) => !ok.includes(x));
        if (missing.length) return fail(`Not documents in this entity's drive: ${missing.join(", ")}`);
      }
      const due = day(row.next_due);
      const next = next_due === undefined ? nextDueAfter(row.frequency as string, due, done) : next_due;
      await db.query(`INSERT INTO ${T}.secretarial_completions (id, obligation_id, entity_id, due_on, done_on, evidence_file_ids, note, recorded_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`, [
        randomUUID(),
        obligation_id,
        entity_id,
        due,
        done,
        ids,
        note ?? null,
        user.id,
      ]);
      await db.query(`UPDATE ${T}.secretarial_obligations SET next_due = $2, updated_at = now() WHERE id = $1`, [obligation_id, next]);
      const linked = ids.length ? (await db.query(`UPDATE ${T}.entity_files SET obligation_id = $1, updated_at = now() WHERE id = ANY($2::uuid[]) AND obligation_id IS NULL RETURNING id`, [obligation_id, ids])).rows.length : 0;
      await store.audit(user.id, "complete_secretarial_obligation", obligation_id, { entity_id, done_on: done, due_on: due, next_due: next, evidence_file_ids: ids, documents_linked: linked });
      return json({ done: true, obligation: await getObligation(db, entity_id, obligation_id) });
    },
  );
}
