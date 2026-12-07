import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { inTransaction, type Db } from "./db.js";
import {
  allowedFileTypes,
  documentLinkSeconds,
  documentMaxBytes,
  documentStoreFromEnv,
  documentStoreMissing,
  extensionOf,
  FILE_TYPES,
  keyOfEntity,
  looksLike,
  scanBytes,
  scannerFromEnv,
  sha256Of,
  versionKey,
  type DocumentStore,
} from "./document-store.js";
import { effectiveRoles, type Entity, type Store, type User } from "./store.js";
import { workspaceRole } from "./workspaces.js";

// A drive per legal entity (a firm, as Mynt's admins registered it by hand): folders and files, like a shared drive.
// It holds the entity's own corporate records (formation documents, minutes and resolutions, statutory registers,
// licence certificates and regulators' letters, policies, audit reports) and is the evidence behind its secretarial
// obligations (secretarial.ts). It is not the compliance of its financial products, which stays with the products
// (the regulatory model, licences, promotion checks, agreement audits) and never reads from here.
//
// Workspaces act for entities: a workspace's owner or admin who is a member of a firm links the workspace to it (or a
// Mynt admin does), and the Studio's workspace settings list the linked entities. Who reads and writes an entity's
// drive (entityAccess):
//   - its members (people whose firm it is) and the owners and admins of a workspace linked to it read;
//   - the owners and admins of a workspace linked to it write (upload, rename, move, delete, share, metadata);
//   - Mynt's admins read every entity's drive, and only they delete a document for good (purge_entity_document);
//   - a licence provider sponsoring one of the entity's products (an approved sponsorship) reads only the folders the
//     entity shares with sponsors, and everything under them, never the rest, never its secretarial calendar.
// Anyone else is told the entity doesn't exist. Every change, every share and every download link is audited with
// the entity's id; list_entity_drive_activity is that trail.
//
// Storage (document-store.ts): one private bucket for every entity's documents, each object under a key Mynt makes
// from ids (entities/<entity>/files/<file>/v<n>-<upload>), never from a name someone typed, and checked against the
// entity's prefix before a link is made. Files never pass through the MCP connection: an upload is a link that stores
// one object (request_entity_document_upload), then Mynt checks what arrived on its own server (size, file type by
// its first bytes, sha256, a malware scan when the server has ClamAV) before the document counts
// (complete_entity_document_upload). A download is a link to one version of one document that stops working within
// minutes. Deleting is soft (the document and its versions stay, restorable, with who and why); purging removes the
// stored bytes and keeps the record.

const T = "financial_products";
const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });
const fail = (error: string) => ({ ...json({ error }), isError: true });
type Row = Record<string, unknown>;
const iso = (v: unknown) => (v == null ? null : new Date(v as string).toISOString());
const day = (v: unknown) => (v == null ? null : typeof v === "string" ? v.slice(0, 10) : new Date(v as Date).toISOString().slice(0, 10));
const today = () => new Date().toISOString().slice(0, 10);
const addDays = (d: string, n: number) => new Date(Date.parse(`${d}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
export const EXPIRING_DAYS = 30;
const UUID = z.string().uuid();
const DATE = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "A date as YYYY-MM-DD");
// A name as people type it: no slashes, no control characters, not "." or "..".
const NAME = (max: number) =>
  z
    .string()
    .trim()
    .min(1)
    .max(max)
    .refine((s) => !/[\\/\u0000-\u001f\u007f]/.test(s) && s !== "." && s !== "..", "A name without slashes or control characters");

// ---- Mynt's own lists: document types and the default folders ----

type DocType = { id: string; label: string; folder: string };
const DRIVE_FILE = fileURLToPath(new URL("../schemas/entity-drive/document-types.json", import.meta.url));
const DRIVE = JSON.parse(readFileSync(DRIVE_FILE, "utf8")) as { version: number; document_types: DocType[]; default_folders: { key: string; name: string }[] };
export const DOCUMENT_TYPES: readonly DocType[] = DRIVE.document_types;
export const DEFAULT_FOLDERS: readonly { key: string; name: string }[] = DRIVE.default_folders;
const DOC_TYPE_IDS = DOCUMENT_TYPES.map((t) => t.id) as [string, ...string[]];
const DOC_TYPE_LABEL = new Map(DOCUMENT_TYPES.map((t) => [t.id, t.label]));

// ---- who may do what ----

export type EntityAccess = {
  entity: Entity;
  read: boolean; // the whole drive and the secretarial calendar
  write: boolean; // an owner or admin of a workspace linked to it
  admin: boolean; // a Mynt admin: reads all, purges
  member: boolean; // the caller's own firm
  sponsor: boolean; // reads only the folders shared with sponsors (when read is false)
  manages: string[]; // the linked workspaces the caller is an owner or admin of
};

/** What `user` may do with entity `entityId`'s drive, or null when they may see nothing of it. */
export async function entityAccess(store: Store, user: User, entityId: string): Promise<EntityAccess | null> {
  if (!UUID.safeParse(entityId).success) return null;
  const entity = await store.getEntity(entityId);
  if (!entity) return null;
  const roles = effectiveRoles(user.roles);
  const admin = roles.includes("admin");
  const member = user.entity_id === entityId;
  const { rows } = await store.db.query(
    `SELECT we.workspace_id::text AS id FROM ${T}.workspace_entities we
       JOIN ${T}.workspace_members m ON m.workspace_id = we.workspace_id AND m.user_id = $2 AND m.role IN ('owner', 'admin')
       JOIN ${T}.workspaces w ON w.id = we.workspace_id AND w.archived_at IS NULL
      WHERE we.entity_id = $1`,
    [entityId, user.id],
  );
  const manages = rows.map((r) => r.id as string);
  const write = manages.length > 0;
  let sponsor = false;
  if (!admin && !member && !write && roles.includes("license_provider") && user.entity_id) {
    const s = await store.db.query(`SELECT 1 FROM ${T}.sponsorships WHERE builder_entity_id = $1 AND provider_entity_id = $2 AND status = 'approved' LIMIT 1`, [entityId, user.entity_id]);
    sponsor = s.rows.length > 0;
  }
  const read = admin || member || write;
  if (!read && !sponsor) return null;
  return { entity, read, write, admin, member, sponsor: !read && sponsor, manages };
}

const NOT_FOUND = (id: string) => `No entity you can see with id '${id}'`;

// The folders shared with sponsors, with everything under them.
async function sharedFolderIds(db: Pick<Db, "query">, entityId: string): Promise<Set<string>> {
  const { rows } = await db.query(
    `WITH RECURSIVE s AS (
       SELECT id FROM ${T}.entity_folders WHERE entity_id = $1 AND shared_with_sponsors AND deleted_at IS NULL
       UNION SELECT f.id FROM ${T}.entity_folders f JOIN s ON f.parent_id = s.id WHERE f.deleted_at IS NULL
     ) SELECT id::text AS id FROM s`,
    [entityId],
  );
  return new Set(rows.map((r) => r.id as string));
}

/** Makes the entity's drive with its default folders the first time it is used (never again). */
export async function ensureDrive(store: Store, entityId: string, actorId: string | null): Promise<boolean> {
  const made = await inTransaction(store.db, async (tx) => {
    const r = await tx.query(`INSERT INTO ${T}.entity_drives (entity_id) VALUES ($1) ON CONFLICT DO NOTHING RETURNING entity_id`, [entityId]);
    if (!r.rows.length) return false;
    for (const f of DEFAULT_FOLDERS)
      await tx.query(`INSERT INTO ${T}.entity_folders (id, entity_id, parent_id, name, default_key, created_by) VALUES ($1, $2, NULL, $3, $4, $5)`, [randomUUID(), entityId, f.name, f.key, actorId]);
    return true;
  });
  if (made) await store.audit(actorId, "entity_drive_created", entityId, { entity_id: entityId, folders: DEFAULT_FOLDERS.map((f) => f.name) });
  return made;
}

// ---- shapes ----

type Folder = { id: string; name: string; parent_id: string | null; default_key: string | null; shared_with_sponsors: boolean; shared: boolean; folders: number; files: number; deleted_at: string | null };
const toFolder = (r: Row, shared: Set<string>): Folder => ({
  id: r.id as string,
  name: r.name as string,
  parent_id: (r.parent_id as string | null) ?? null,
  default_key: (r.default_key as string | null) ?? null,
  shared_with_sponsors: r.shared_with_sponsors === true,
  shared: shared.has(r.id as string),
  folders: Number(r.n_folders ?? 0),
  files: Number(r.n_files ?? 0),
  deleted_at: iso(r.deleted_at),
});

export const expiryState = (expiry: string | null, now = today()): "expired" | "expiring" | "valid" | "none" =>
  !expiry ? "none" : expiry < now ? "expired" : expiry <= addDays(now, EXPIRING_DAYS) ? "expiring" : "valid";

const FILE_SELECT = `SELECT f.*, v.size_bytes, v.content_type, v.scan_status, v.scan_detail, v.uploaded_at, v.uploaded_by, v.sha256, u.name AS uploaded_by_name, o.title AS obligation_title
  FROM ${T}.entity_files f
  LEFT JOIN ${T}.entity_file_versions v ON v.file_id = f.id AND v.version = f.current_version
  LEFT JOIN ${T}.users u ON u.id = v.uploaded_by
  LEFT JOIN ${T}.secretarial_obligations o ON o.id = f.obligation_id`;

const toFile = (r: Row, path: string[] | null = null) => {
  const expiry = day(r.expiry_date);
  const ext = extensionOf(r.name as string);
  return {
    id: r.id as string,
    name: r.name as string,
    folder_id: r.folder_id as string,
    ...(path ? { path: path.join(" / ") } : {}),
    document_type: r.document_type as string,
    document_type_label: DOC_TYPE_LABEL.get(r.document_type as string) ?? String(r.document_type),
    effective_date: day(r.effective_date),
    expiry_date: expiry,
    expiry_state: expiryState(expiry),
    obligation: r.obligation_id ? { id: r.obligation_id as string, title: (r.obligation_title as string | null) ?? null } : null,
    version: Number(r.current_version),
    size_bytes: r.size_bytes == null ? null : Number(r.size_bytes),
    content_type: (r.content_type as string | null) ?? null,
    preview: FILE_TYPES[ext]?.preview ?? false,
    scan_status: (r.scan_status as string | null) ?? null,
    uploaded_by: r.uploaded_by ? { user_id: r.uploaded_by as string, name: (r.uploaded_by_name as string | null) ?? null } : null,
    uploaded_at: iso(r.uploaded_at),
    created_at: iso(r.created_at),
    deleted_at: iso(r.deleted_at),
    delete_reason: (r.delete_reason as string | null) ?? null,
    purged: r.purged_at != null,
  };
};
export type DriveFile = ReturnType<typeof toFile>;

async function folderRow(db: Pick<Db, "query">, entityId: string, folderId: string): Promise<Row | undefined> {
  if (!UUID.safeParse(folderId).success) return undefined;
  return (await db.query(`SELECT * FROM ${T}.entity_folders WHERE id = $1 AND entity_id = $2`, [folderId, entityId])).rows[0];
}
async function fileRow(db: Pick<Db, "query">, entityId: string, fileId: string): Promise<Row | undefined> {
  if (!UUID.safeParse(fileId).success) return undefined;
  return (await db.query(`${FILE_SELECT} WHERE f.id = $1 AND f.entity_id = $2`, [fileId, entityId])).rows[0];
}

// The folder and its ancestors, top first.
async function breadcrumb(db: Pick<Db, "query">, folderId: string): Promise<{ id: string; name: string }[]> {
  const { rows } = await db.query(
    `WITH RECURSIVE a AS (
       SELECT id, parent_id, name, 0 AS depth FROM ${T}.entity_folders WHERE id = $1
       UNION ALL SELECT f.id, f.parent_id, f.name, a.depth + 1 FROM ${T}.entity_folders f JOIN a ON f.id = a.parent_id WHERE a.depth < 50
     ) SELECT id::text AS id, name FROM a ORDER BY depth DESC`,
    [folderId],
  );
  return rows.map((r) => ({ id: r.id as string, name: r.name as string }));
}

async function descendantFolders(db: Pick<Db, "query">, folderId: string): Promise<string[]> {
  const { rows } = await db.query(
    `WITH RECURSIVE d AS (SELECT id FROM ${T}.entity_folders WHERE id = $1 UNION SELECT f.id FROM ${T}.entity_folders f JOIN d ON f.parent_id = d.id) SELECT id::text AS id FROM d`,
    [folderId],
  );
  return rows.map((r) => r.id as string);
}

// Every folder's path, for search results.
async function folderPaths(db: Pick<Db, "query">, entityId: string): Promise<Map<string, string[]>> {
  const { rows } = await db.query(`SELECT id::text AS id, parent_id::text AS parent_id, name FROM ${T}.entity_folders WHERE entity_id = $1`, [entityId]);
  const by = new Map(rows.map((r) => [r.id as string, r]));
  const out = new Map<string, string[]>();
  for (const r of rows) {
    const path: string[] = [];
    let cur: Row | undefined = r;
    for (let i = 0; cur && i < 50; i++) {
      path.unshift(cur.name as string);
      cur = cur.parent_id ? by.get(cur.parent_id as string) : undefined;
    }
    out.set(r.id as string, path);
  }
  return out;
}

const nameTaken = async (db: Pick<Db, "query">, kind: "file" | "folder", entityId: string, parentId: string | null, name: string, except: string | null = null) =>
  kind === "file"
    ? (await db.query(`SELECT 1 FROM ${T}.entity_files WHERE folder_id = $1 AND lower(name) = lower($2) AND deleted_at IS NULL AND id::text <> coalesce($3, '')`, [parentId, name, except])).rows.length > 0
    : (
        await db.query(
          `SELECT 1 FROM ${T}.entity_folders WHERE entity_id = $1 AND parent_id IS NOT DISTINCT FROM $2::uuid AND lower(name) = lower($3) AND deleted_at IS NULL AND id::text <> coalesce($4, '')`,
          [entityId, parentId, name, except],
        )
      ).rows.length > 0;

/** The obligation a document evidences must be the same entity's. */
async function obligationOf(db: Pick<Db, "query">, entityId: string, obligationId: string): Promise<boolean> {
  return (await db.query(`SELECT 1 FROM ${T}.secretarial_obligations WHERE id = $1 AND entity_id = $2 AND retired_at IS NULL`, [obligationId, entityId])).rows.length > 0;
}

// ---- the drive's summary, for the entity page and the workspace's Entities tab ----

export async function driveSummary(store: Store, entityId: string) {
  const r = (
    await store.db.query(
      `SELECT (SELECT count(*)::int FROM ${T}.entity_folders WHERE entity_id = $1 AND deleted_at IS NULL) AS folders,
              (SELECT count(*)::int FROM ${T}.entity_files WHERE entity_id = $1 AND deleted_at IS NULL) AS files,
              (SELECT count(*)::int FROM ${T}.entity_files WHERE entity_id = $1 AND deleted_at IS NULL AND expiry_date < current_date) AS expired,
              (SELECT count(*)::int FROM ${T}.entity_files WHERE entity_id = $1 AND deleted_at IS NULL AND expiry_date >= current_date AND expiry_date <= current_date + $2::int) AS expiring,
              (SELECT coalesce(sum(v.size_bytes), 0)::bigint FROM ${T}.entity_file_versions v WHERE v.entity_id = $1 AND v.purged_at IS NULL) AS bytes,
              (SELECT count(*)::int FROM ${T}.entity_files f JOIN ${T}.entity_file_versions v ON v.file_id = f.id AND v.version = f.current_version WHERE f.entity_id = $1 AND f.deleted_at IS NULL AND v.scan_status = 'not_scanned') AS not_scanned`,
      [entityId, EXPIRING_DAYS],
    )
  ).rows[0];
  return { folders: Number(r.folders), files: Number(r.files), expired: Number(r.expired), expiring: Number(r.expiring), stored_bytes: Number(r.bytes), not_scanned: Number(r.not_scanned) };
}

/** What this server's drive can take, for the Studio and the answers: never a guess. */
export function driveLimits(env: NodeJS.ProcessEnv = process.env) {
  const missing = documentStoreMissing(env);
  const scanner = scannerFromEnv(env);
  return {
    storage: missing.length ? { configured: false, missing } : { configured: true, missing: [] as string[] },
    max_bytes: documentMaxBytes(env),
    file_types: allowedFileTypes(env),
    link_seconds: documentLinkSeconds(env),
    malware_scan: scanner ? "clamav" : "not_scanned",
    malware_scan_words: scanner ? "Each upload is scanned by the server's ClamAV daemon before it counts" : "Not scanned: this server has no malware scanner set up (ENTITY_DOCS_SCANNER), so every document is recorded as not scanned",
  };
}

// ---- workspaces and the entities they act for ----

export async function linkedEntities(db: Pick<Db, "query">, workspaceId: string): Promise<{ entity_id: string; name: string; linked_at: string | null; linked_by: string | null }[]> {
  const { rows } = await db.query(
    `SELECT we.entity_id::text AS entity_id, e.name, we.linked_at, u.name AS linked_by FROM ${T}.workspace_entities we
       JOIN ${T}.entities e ON e.id = we.entity_id LEFT JOIN ${T}.users u ON u.id = we.linked_by
      WHERE we.workspace_id::text = $1 ORDER BY e.name`,
    [workspaceId],
  );
  return rows.map((r) => ({ entity_id: r.entity_id as string, name: r.name as string, linked_at: iso(r.linked_at), linked_by: (r.linked_by as string | null) ?? null }));
}

export interface EntityDriveOptions {
  admin: boolean;
  documents?: () => DocumentStore | null; // where documents are stored; the server's settings when not given
  env?: NodeJS.ProcessEnv;
}

export function registerEntityDriveTools(server: McpServer, store: Store, user: User, o: EntityDriveOptions) {
  const env = o.env ?? process.env;
  const documents = o.documents ?? (() => documentStoreFromEnv(env));
  const db = store.db;
  const access = (entityId: string) => entityAccess(store, user, entityId);
  const managerOf = async (workspaceId: string) => {
    const role = await workspaceRole(db, workspaceId, user.id);
    return role === "owner" || role === "admin";
  };

  // ---- the workspace's entities ----

  server.registerTool(
    "list_workspace_entities",
    {
      title: "Legal entities a workspace acts for",
      description:
        "The legal entities (firms) a workspace is linked to, for its Settings → Entities tab: each with whether you may read or change its drive, and, where you may read it, how many documents it holds, how many expire soon or have expired, and its secretarial obligations overdue or due. Any member of the workspace sees the list; what is inside each entity is only for those who may read it. Also says which firm you may link (your own, when you are an owner or admin of the workspace).",
      inputSchema: { workspace_id: UUID },
      annotations: { readOnlyHint: true },
    },
    async ({ workspace_id }) => {
      const role = await workspaceRole(db, workspace_id, user.id);
      const admin = o.admin;
      if (!role && !admin) return fail(`No workspace of yours with id '${workspace_id}'`);
      const out = [];
      for (const l of await linkedEntities(db, workspace_id)) {
        const a = await access(l.entity_id);
        const readable = !!a?.read;
        const secretarial = readable ? await secretarialCounts(db, l.entity_id) : null;
        out.push({
          ...l,
          legal_form: a?.entity.legal_form ?? null,
          status: a?.entity.status ?? null,
          can_read: readable,
          can_write: !!a?.write,
          drive: readable ? await driveSummary(store, l.entity_id) : null,
          secretarial,
        });
      }
      const linkable = user.entity_id && (role === "owner" || role === "admin") && !out.some((e) => e.entity_id === user.entity_id) ? await store.getEntity(user.entity_id) : null;
      return json({ workspace_id, entities: out, can_link: { own_firm: linkable ? { entity_id: linkable.id, name: linkable.name } : null, any_firm: admin }, limits: driveLimits(env) });
    },
  );

  server.registerTool(
    "link_workspace_entity",
    {
      title: "Link a legal entity to a workspace",
      description:
        "Says the workspace acts for this legal entity (a firm Mynt's admins registered): its owners and admins then keep the entity's drive and secretarial calendar, and its members who belong to the firm read them. Only an owner or admin of the workspace who is a member of that firm may link it, or a Mynt admin. Makes the entity's drive with its default folders the first time. Audited.",
      inputSchema: { workspace_id: UUID, entity_id: UUID },
    },
    async ({ workspace_id, entity_id }) => {
      const manager = await managerOf(workspace_id);
      if (!manager && !o.admin) return fail(`Only an owner or admin of the workspace links an entity to it`);
      const entity = await store.getEntity(entity_id);
      if (!entity || (!o.admin && user.entity_id !== entity_id)) return fail(`You may link only a firm you are a member of${o.admin ? "" : " (ask a Mynt admin to add you to it, or to link it)"}`);
      const ws = (await db.query(`SELECT archived_at FROM ${T}.workspaces WHERE id = $1`, [workspace_id])).rows[0];
      if (!ws) return fail(`No workspace with id '${workspace_id}'`);
      if (ws.archived_at) return fail("The workspace is archived");
      const r = await db.query(`INSERT INTO ${T}.workspace_entities (workspace_id, entity_id, linked_by) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING RETURNING linked_at`, [workspace_id, entity_id, user.id]);
      if (!r.rows.length) return json({ linked: true, already: true, workspace_id, entity_id });
      await store.audit(user.id, "link_workspace_entity", workspace_id, { workspace_id, entity_id, entity: entity.name });
      const drive_created = await ensureDrive(store, entity_id, user.id);
      return json({ linked: true, workspace_id, entity_id, entity: entity.name, drive_created });
    },
  );

  server.registerTool(
    "unlink_workspace_entity",
    {
      title: "Unlink a legal entity from a workspace",
      description:
        "The workspace stops acting for the entity: its owners and admins no longer keep the entity's drive or calendar through it (the entity's own members still read them, and nothing is deleted). An owner or admin of the workspace, or a Mynt admin. Audited.",
      inputSchema: { workspace_id: UUID, entity_id: UUID },
      annotations: { destructiveHint: true },
    },
    async ({ workspace_id, entity_id }) => {
      if (!(await managerOf(workspace_id)) && !o.admin) return fail(`Only an owner or admin of the workspace unlinks an entity from it`);
      const r = await db.query(`DELETE FROM ${T}.workspace_entities WHERE workspace_id = $1 AND entity_id = $2 RETURNING entity_id`, [workspace_id, entity_id]);
      if (!r.rows.length) return fail("That entity isn't linked to this workspace");
      await store.audit(user.id, "unlink_workspace_entity", workspace_id, { workspace_id, entity_id });
      return json({ unlinked: true, workspace_id, entity_id });
    },
  );

  // ---- the entity ----

  server.registerTool(
    "get_entity_overview",
    {
      title: "A legal entity's page",
      description:
        "One legal entity, for its page: its facts (name, legal form, incorporation, identifiers, status), what you may do, the workspaces linked to it that you are in, its drive's totals (folders, documents, expired and expiring within 30 days, documents not scanned for malware), its secretarial obligations by status, its members and its licences (as registered; the licences' compliance stays in the product areas), and what this server's drive takes (storage set up or not, size limit, file types, how long links work, malware scanning or not). A licence provider sponsoring its products sees only its name and the folders shared with sponsors.",
      inputSchema: { entity_id: UUID },
      annotations: { readOnlyHint: true },
    },
    async ({ entity_id }) => {
      const a = await access(entity_id);
      if (!a) return fail(NOT_FOUND(entity_id));
      const you = { read: a.read, write: a.write, admin: a.admin, member: a.member, sponsor_only: a.sponsor, purge: a.admin };
      if (!a.read) {
        const shared = await sharedFolderIds(db, entity_id);
        return json({ entity: { id: a.entity.id, name: a.entity.name }, you, shared_folders: shared.size, limits: driveLimits(env) });
      }
      await ensureDrive(store, entity_id, null);
      const { rows: workspaces } = await db.query(
        `SELECT w.id::text AS id, w.name, we.linked_at FROM ${T}.workspace_entities we JOIN ${T}.workspaces w ON w.id = we.workspace_id
          WHERE we.entity_id = $1 AND ($2 OR EXISTS (SELECT 1 FROM ${T}.workspace_members m WHERE m.workspace_id = w.id AND m.user_id = $3)) ORDER BY w.name`,
        [entity_id, a.admin, user.id],
      );
      const members = (await store.entityMembers(entity_id)).map((m) => ({ user_id: m.id, name: m.name, roles: m.roles }));
      const licences = (await store.licensesOf(entity_id)).map((l) => ({
        id: l.id,
        region: l.region,
        regulator_id: l.regulator_id,
        licence_type: l.license_id,
        jurisdiction: l.jurisdiction,
        registration_number: l.registration_number,
        status: l.status,
        valid_from: l.valid_from,
        valid_to: l.valid_to,
      }));
      return json({
        entity: { id: a.entity.id, name: a.entity.name, legal_form: a.entity.legal_form, incorporation: a.entity.incorporation, identifiers: a.entity.identifiers, status: a.entity.status, regions: a.entity.regions, created_at: a.entity.created_at },
        you,
        workspaces: workspaces.map((w) => ({ id: w.id, name: w.name, linked_at: iso(w.linked_at) })),
        drive: await driveSummary(store, entity_id),
        secretarial: await secretarialCounts(db, entity_id),
        members,
        licences,
        limits: driveLimits(env),
      });
    },
  );

  // ---- the drive ----

  server.registerTool(
    "list_entity_documents",
    {
      title: "Browse a legal entity's drive",
      description:
        "A legal entity's drive, one folder at a time like a file browser: the folder's breadcrumb, its subfolders and its documents (name, document type, effective and expiry dates, size, version, who uploaded it and when, malware scan). Without folder_id, the top. With query, document_type or expiry, a search across the whole drive instead (each document with its folder's path). include_deleted (those who change the drive, and Mynt admins) adds deleted folders and documents, to restore them. A licence provider sponsoring the entity's products sees only the folders shared with sponsors.",
      inputSchema: {
        entity_id: UUID,
        folder_id: UUID.optional(),
        query: z.string().trim().max(100).optional().describe("Part of a document's name"),
        document_type: z.enum(DOC_TYPE_IDS).optional(),
        expiry: z.enum(["expired", "expiring", "valid", "none"]).optional().describe(`expired; expiring within ${EXPIRING_DAYS} days; valid beyond that; none: no expiry date`),
        include_deleted: z.boolean().default(false),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ entity_id, folder_id, query, document_type, expiry, include_deleted }) => {
      const a = await access(entity_id);
      if (!a) return fail(NOT_FOUND(entity_id));
      if (a.read) await ensureDrive(store, entity_id, null);
      const deleted = include_deleted && (a.write || a.admin);
      const shared = await sharedFolderIds(db, entity_id);
      const visible = (folderId: string) => a.read || shared.has(folderId);
      const search = !!(query || document_type || expiry);
      if (search) {
        const { rows } = await db.query(
          `${FILE_SELECT} WHERE f.entity_id = $1 AND ($2::boolean OR f.deleted_at IS NULL) AND ($3::text IS NULL OR f.name ILIKE '%' || $3 || '%') AND ($4::text IS NULL OR f.document_type = $4)
           ORDER BY lower(f.name) LIMIT 500`,
          [entity_id, deleted, query ? query.replace(/[%_\\]/g, (c) => `\\${c}`) : null, document_type ?? null],
        );
        const paths = await folderPaths(db, entity_id);
        const scope = folder_id ? new Set(await descendantFolders(db, folder_id)) : null;
        const files = rows
          .filter((r) => visible(r.folder_id as string) && (!scope || scope.has(r.folder_id as string)))
          .map((r) => toFile(r, a.read ? (paths.get(r.folder_id as string) ?? []) : null))
          .filter((f) => !expiry || f.expiry_state === expiry);
        return json({ entity_id, search: { query: query ?? null, document_type: document_type ?? null, expiry: expiry ?? null, within_folder: folder_id ?? null }, files, you: { write: a.write, sponsor_only: a.sponsor } });
      }
      let current: Row | undefined;
      if (folder_id) {
        current = await folderRow(db, entity_id, folder_id);
        if (!current || !visible(folder_id) || (current.deleted_at && !deleted)) return fail(`No folder with id '${folder_id}' in this entity's drive`);
      }
      const { rows: folders } = await db.query(
        `SELECT f.*, (SELECT count(*)::int FROM ${T}.entity_folders c WHERE c.parent_id = f.id AND c.deleted_at IS NULL) AS n_folders,
                (SELECT count(*)::int FROM ${T}.entity_files x WHERE x.folder_id = f.id AND x.deleted_at IS NULL) AS n_files
           FROM ${T}.entity_folders f WHERE f.entity_id = $1 AND f.parent_id IS NOT DISTINCT FROM $2::uuid AND ($3::boolean OR f.deleted_at IS NULL) ORDER BY lower(f.name)`,
        [entity_id, folder_id ?? null, deleted],
      );
      const files = folder_id
        ? (await db.query(`${FILE_SELECT} WHERE f.entity_id = $1 AND f.folder_id = $2 AND ($3::boolean OR f.deleted_at IS NULL) ORDER BY lower(f.name)`, [entity_id, folder_id, deleted])).rows.map((r) => toFile(r))
        : [];
      return json({
        entity_id,
        folder: current ? toFolder(current, shared) : null,
        // A sponsor sees only the shared part of the path: never the names of folders above what is shared.
        breadcrumb: folder_id ? (await breadcrumb(db, folder_id)).filter((b) => visible(b.id)) : [],
        folders: folders.filter((f) => visible(f.id as string)).map((f) => toFolder(f, shared)),
        files,
        you: { write: a.write, sponsor_only: a.sponsor },
      });
    },
  );

  server.registerTool(
    "get_entity_document",
    {
      title: "One document in a legal entity's drive",
      description:
        "One document: its details, every version (size, type, sha256, malware scan, who uploaded it and when; a purged version says so), its folder's path, and its history from the audit trail (uploads, renames, moves, metadata changes, deletes, restores, download links). Readers of the entity's drive, or a sponsor when its folder is shared with sponsors.",
      inputSchema: { entity_id: UUID, file_id: UUID },
      annotations: { readOnlyHint: true },
    },
    async ({ entity_id, file_id }) => {
      const a = await access(entity_id);
      if (!a) return fail(NOT_FOUND(entity_id));
      const r = await fileRow(db, entity_id, file_id);
      if (!r || (!a.read && !(await sharedFolderIds(db, entity_id)).has(r.folder_id as string)) || (r.deleted_at && !a.write && !a.admin)) return fail(`No document with id '${file_id}' in this entity's drive`);
      const { rows: versions } = await db.query(
        `SELECT v.*, u.name AS uploaded_by_name FROM ${T}.entity_file_versions v LEFT JOIN ${T}.users u ON u.id = v.uploaded_by WHERE v.file_id = $1 ORDER BY v.version DESC`,
        [file_id],
      );
      const history = a.read
        ? (
            await db.query(
              `SELECT l.action, l.details, l.created_at, u.name AS actor FROM ${T}.audit_log l LEFT JOIN ${T}.users u ON u.id = l.actor_id WHERE l.target = $1 ORDER BY l.created_at DESC, l.seq DESC LIMIT 100`,
              [file_id],
            )
          ).rows.map((h) => ({ at: iso(h.created_at), action: h.action, actor: h.actor ?? null, details: h.details }))
        : null;
      return json({
        document: toFile(r, a.read ? ((await folderPaths(db, entity_id)).get(r.folder_id as string) ?? []) : null),
        versions: versions.map((v) => ({
          version: Number(v.version),
          size_bytes: Number(v.size_bytes),
          content_type: v.content_type,
          sha256: v.sha256,
          scan_status: v.scan_status,
          scan_detail: v.scan_detail ?? null,
          uploaded_by: v.uploaded_by ? { user_id: v.uploaded_by, name: v.uploaded_by_name ?? null } : null,
          uploaded_at: iso(v.uploaded_at),
          purged: v.purged_at != null,
        })),
        history,
      });
    },
  );

  server.registerTool(
    "create_entity_folder",
    {
      title: "New folder in a legal entity's drive",
      description: "Adds a folder to a legal entity's drive, at the top or inside parent_id. Owners and admins of a workspace linked to the entity. Audited.",
      inputSchema: { entity_id: UUID, parent_id: UUID.optional(), name: NAME(120) },
    },
    async ({ entity_id, parent_id, name }) => {
      const a = await access(entity_id);
      if (!a) return fail(NOT_FOUND(entity_id));
      if (!a.write) return fail("Only the owners and admins of a workspace linked to this entity change its drive");
      await ensureDrive(store, entity_id, user.id);
      if (parent_id) {
        const p = await folderRow(db, entity_id, parent_id);
        if (!p || p.deleted_at) return fail(`No folder with id '${parent_id}' in this entity's drive`);
      }
      if (await nameTaken(db, "folder", entity_id, parent_id ?? null, name)) return fail(`There is already a folder called '${name}' here`);
      const id = randomUUID();
      await db.query(`INSERT INTO ${T}.entity_folders (id, entity_id, parent_id, name, created_by) VALUES ($1, $2, $3, $4, $5)`, [id, entity_id, parent_id ?? null, name, user.id]);
      await store.audit(user.id, "create_entity_folder", id, { entity_id, parent_id: parent_id ?? null, name });
      return json({ folder: { id, name, parent_id: parent_id ?? null } });
    },
  );

  const KIND = z.enum(["file", "folder"]);

  server.registerTool(
    "rename_entity_drive_item",
    {
      title: "Rename a document or folder",
      description: "Renames a document or a folder in a legal entity's drive (a name not already used in the same folder). Owners and admins of a workspace linked to the entity. Audited, old name to new.",
      inputSchema: { entity_id: UUID, kind: KIND, id: UUID, name: NAME(200) },
    },
    async ({ entity_id, kind, id, name }) => {
      const a = await access(entity_id);
      if (!a) return fail(NOT_FOUND(entity_id));
      if (!a.write) return fail("Only the owners and admins of a workspace linked to this entity change its drive");
      if (kind === "folder") {
        if (name.length > 120) return fail("A folder's name is at most 120 characters");
        const f = await folderRow(db, entity_id, id);
        if (!f || f.deleted_at) return fail(`No folder with id '${id}' in this entity's drive`);
        if (await nameTaken(db, "folder", entity_id, (f.parent_id as string | null) ?? null, name, id)) return fail(`There is already a folder called '${name}' there`);
        await db.query(`UPDATE ${T}.entity_folders SET name = $2 WHERE id = $1`, [id, name]);
        await store.audit(user.id, "rename_entity_folder", id, { entity_id, from: f.name, to: name });
      } else {
        const f = await fileRow(db, entity_id, id);
        if (!f || f.deleted_at) return fail(`No document with id '${id}' in this entity's drive`);
        if (extensionOf(name) !== extensionOf(f.name as string)) return fail(`Keep the file's type: the name must end in .${extensionOf(f.name as string)}`);
        if (await nameTaken(db, "file", entity_id, f.folder_id as string, name, id)) return fail(`There is already a document called '${name}' in that folder`);
        await db.query(`UPDATE ${T}.entity_files SET name = $2, updated_at = now() WHERE id = $1`, [id, name]);
        await store.audit(user.id, "rename_entity_document", id, { entity_id, from: f.name, to: name });
      }
      return json({ renamed: true, kind, id, name });
    },
  );

  server.registerTool(
    "move_entity_drive_item",
    {
      title: "Move a document or folder",
      description:
        "Moves a document into another folder of the same entity's drive, or a folder under another folder (to_folder_id; a folder without it goes to the top). Never into a different entity's drive, and never a folder into itself. Owners and admins of a workspace linked to the entity. Audited.",
      inputSchema: { entity_id: UUID, kind: KIND, id: UUID, to_folder_id: UUID.optional() },
    },
    async ({ entity_id, kind, id, to_folder_id }) => {
      const a = await access(entity_id);
      if (!a) return fail(NOT_FOUND(entity_id));
      if (!a.write) return fail("Only the owners and admins of a workspace linked to this entity change its drive");
      if (to_folder_id) {
        const t = await folderRow(db, entity_id, to_folder_id);
        if (!t || t.deleted_at) return fail(`No folder with id '${to_folder_id}' in this entity's drive`);
      }
      if (kind === "file") {
        if (!to_folder_id) return fail("A document lives in a folder: give to_folder_id");
        const f = await fileRow(db, entity_id, id);
        if (!f || f.deleted_at) return fail(`No document with id '${id}' in this entity's drive`);
        if (f.folder_id === to_folder_id) return json({ moved: false, reason: "It is already there" });
        if (await nameTaken(db, "file", entity_id, to_folder_id, f.name as string)) return fail(`There is already a document called '${f.name}' in that folder: rename one first`);
        await db.query(`UPDATE ${T}.entity_files SET folder_id = $2, updated_at = now() WHERE id = $1`, [id, to_folder_id]);
        await store.audit(user.id, "move_entity_document", id, { entity_id, from_folder_id: f.folder_id, to_folder_id });
      } else {
        const f = await folderRow(db, entity_id, id);
        if (!f || f.deleted_at) return fail(`No folder with id '${id}' in this entity's drive`);
        if (to_folder_id && (await descendantFolders(db, id)).includes(to_folder_id)) return fail("A folder can't go inside itself");
        if ((f.parent_id ?? null) === (to_folder_id ?? null)) return json({ moved: false, reason: "It is already there" });
        if (await nameTaken(db, "folder", entity_id, to_folder_id ?? null, f.name as string)) return fail(`There is already a folder called '${f.name}' there: rename one first`);
        await db.query(`UPDATE ${T}.entity_folders SET parent_id = $2 WHERE id = $1`, [id, to_folder_id ?? null]);
        await store.audit(user.id, "move_entity_folder", id, { entity_id, from_folder_id: f.parent_id ?? null, to_folder_id: to_folder_id ?? null });
      }
      return json({ moved: true, kind, id, to_folder_id: to_folder_id ?? null });
    },
  );

  server.registerTool(
    "delete_entity_drive_item",
    {
      title: "Delete a document or folder",
      description:
        "Deletes a document, or a folder with everything in it, from a legal entity's drive: softly (it stays, with every version, who deleted it, when and why, and can be restored with restore_entity_drive_item). Needs confirm: true. Only a Mynt admin removes a document for good (purge_entity_document). Owners and admins of a workspace linked to the entity. Audited.",
      inputSchema: { entity_id: UUID, kind: KIND, id: UUID, reason: z.string().trim().max(500).optional(), confirm: z.literal(true).describe("true: yes, delete it") },
      annotations: { destructiveHint: true },
    },
    async ({ entity_id, kind, id, reason }) => {
      const a = await access(entity_id);
      if (!a) return fail(NOT_FOUND(entity_id));
      if (!a.write) return fail("Only the owners and admins of a workspace linked to this entity change its drive");
      if (kind === "file") {
        const f = await fileRow(db, entity_id, id);
        if (!f || f.deleted_at) return fail(`No document with id '${id}' in this entity's drive`);
        await db.query(`UPDATE ${T}.entity_files SET deleted_at = now(), deleted_by = $2, delete_reason = $3 WHERE id = $1`, [id, user.id, reason ?? null]);
        await store.audit(user.id, "delete_entity_document", id, { entity_id, name: f.name, folder_id: f.folder_id, reason: reason ?? null });
        return json({ deleted: true, kind, id, restorable: true });
      }
      const f = await folderRow(db, entity_id, id);
      if (!f || f.deleted_at) return fail(`No folder with id '${id}' in this entity's drive`);
      const ids = await descendantFolders(db, id);
      const counts = await inTransaction(db, async (tx) => {
        const at = (await tx.query(`SELECT now() AS at`)).rows[0].at;
        const files = await tx.query(`UPDATE ${T}.entity_files SET deleted_at = $2, deleted_by = $3, delete_reason = $4 WHERE folder_id = ANY($1::uuid[]) AND deleted_at IS NULL RETURNING id`, [ids, at, user.id, reason ?? `Folder '${f.name}' deleted`]);
        const folders = await tx.query(`UPDATE ${T}.entity_folders SET deleted_at = $2, deleted_by = $3 WHERE id = ANY($1::uuid[]) AND deleted_at IS NULL RETURNING id`, [ids, at, user.id]);
        return { files: files.rows.length, folders: folders.rows.length };
      });
      await store.audit(user.id, "delete_entity_folder", id, { entity_id, name: f.name, reason: reason ?? null, ...counts });
      return json({ deleted: true, kind, id, ...counts, restorable: true });
    },
  );

  server.registerTool(
    "restore_entity_drive_item",
    {
      title: "Restore a deleted document or folder",
      description:
        "Brings back a deleted document (into its folder, which must not be deleted) or a deleted folder with what was deleted with it. Not a purged document. Owners and admins of a workspace linked to the entity. Audited.",
      inputSchema: { entity_id: UUID, kind: KIND, id: UUID },
    },
    async ({ entity_id, kind, id }) => {
      const a = await access(entity_id);
      if (!a) return fail(NOT_FOUND(entity_id));
      if (!a.write) return fail("Only the owners and admins of a workspace linked to this entity change its drive");
      if (kind === "file") {
        const f = await fileRow(db, entity_id, id);
        if (!f || !f.deleted_at) return fail(`No deleted document with id '${id}' in this entity's drive`);
        if (f.purged_at) return fail("That document was purged: its contents are gone");
        const folder = await folderRow(db, entity_id, f.folder_id as string);
        if (folder?.deleted_at) return fail("Its folder is deleted: restore the folder first");
        if (await nameTaken(db, "file", entity_id, f.folder_id as string, f.name as string)) return fail(`Another document called '${f.name}' is in that folder now: rename it first`);
        await db.query(`UPDATE ${T}.entity_files SET deleted_at = NULL, deleted_by = NULL, delete_reason = NULL WHERE id = $1`, [id]);
        await store.audit(user.id, "restore_entity_document", id, { entity_id, name: f.name });
        return json({ restored: true, kind, id });
      }
      const f = await folderRow(db, entity_id, id);
      if (!f || !f.deleted_at) return fail(`No deleted folder with id '${id}' in this entity's drive`);
      if (f.parent_id) {
        const p = await folderRow(db, entity_id, f.parent_id as string);
        if (p?.deleted_at) return fail("Its parent folder is deleted: restore that first");
      }
      if (await nameTaken(db, "folder", entity_id, (f.parent_id as string | null) ?? null, f.name as string)) return fail(`Another folder called '${f.name}' is there now: rename it first`);
      const ids = await descendantFolders(db, id);
      const counts = await inTransaction(db, async (tx) => {
        const folders = await tx.query(`UPDATE ${T}.entity_folders SET deleted_at = NULL, deleted_by = NULL WHERE id = ANY($1::uuid[]) AND deleted_at = $2 RETURNING id`, [ids, f.deleted_at]);
        const files = await tx.query(
          `UPDATE ${T}.entity_files SET deleted_at = NULL, deleted_by = NULL, delete_reason = NULL WHERE folder_id = ANY($1::uuid[]) AND deleted_at = $2 AND purged_at IS NULL RETURNING id`,
          [ids, f.deleted_at],
        );
        return { folders: folders.rows.length, files: files.rows.length };
      });
      await store.audit(user.id, "restore_entity_folder", id, { entity_id, name: f.name, ...counts });
      return json({ restored: true, kind, id, ...counts });
    },
  );

  if (o.admin) {
    server.registerTool(
      "purge_entity_document",
      {
        title: "Delete a document for good",
        description:
          "Mynt admin: removes a deleted document's stored bytes, every version, for good. Only a document already deleted (delete_entity_drive_item). Its record stays (name, versions' sizes and digests, who purged it and why), so the audit trail still makes sense. Needs confirm: true and a reason. Audited.",
        inputSchema: { entity_id: UUID, file_id: UUID, reason: z.string().trim().min(3).max(500), confirm: z.literal(true) },
        annotations: { destructiveHint: true },
      },
      async ({ entity_id, file_id, reason }) => {
          const a = await access(entity_id);
        if (!a) return fail(NOT_FOUND(entity_id));
        const f = await fileRow(db, entity_id, file_id);
        if (!f) return fail(`No document with id '${file_id}' in this entity's drive`);
        if (!f.deleted_at) return fail("Delete it first (delete_entity_drive_item); a purge is for a deleted document");
        if (f.purged_at) return json({ purged: true, already: true });
        const docs = documents();
        if (!docs) return fail(`Entity documents aren't stored on this server yet: ${documentStoreMissing(env).join(", ")} must be set`);
        const { rows } = await db.query(`SELECT version, object_key FROM ${T}.entity_file_versions WHERE file_id = $1 AND purged_at IS NULL`, [file_id]);
        for (const v of rows) {
          if (!keyOfEntity(v.object_key as string, entity_id)) return fail("A stored version isn't under this entity: nothing was removed");
          await docs.delete(v.object_key as string);
        }
        await db.query(`UPDATE ${T}.entity_file_versions SET purged_at = now() WHERE file_id = $1 AND purged_at IS NULL`, [file_id]);
        await db.query(`UPDATE ${T}.entity_files SET purged_at = now(), purged_by = $2 WHERE id = $1`, [file_id, user.id]);
        await store.audit(user.id, "purge_entity_document", file_id, { entity_id, name: f.name, versions: rows.length, reason });
        return json({ purged: true, file_id, versions: rows.length });
      },
    );
  }

  server.registerTool(
    "update_entity_document",
    {
      title: "Change a document's details",
      description:
        "Changes a document's details: its document type (from Mynt's list), effective date, expiry date and the secretarial obligation it evidences (the same entity's; null clears any of the dates or the obligation). Owners and admins of a workspace linked to the entity. Audited, old to new.",
      inputSchema: {
        entity_id: UUID,
        file_id: UUID,
        document_type: z.enum(DOC_TYPE_IDS).optional(),
        effective_date: DATE.nullable().optional(),
        expiry_date: DATE.nullable().optional(),
        obligation_id: UUID.nullable().optional(),
      },
    },
    async ({ entity_id, file_id, document_type, effective_date, expiry_date, obligation_id }) => {
      const a = await access(entity_id);
      if (!a) return fail(NOT_FOUND(entity_id));
      if (!a.write) return fail("Only the owners and admins of a workspace linked to this entity change its drive");
      const f = await fileRow(db, entity_id, file_id);
      if (!f || f.deleted_at) return fail(`No document with id '${file_id}' in this entity's drive`);
      const next = {
        document_type: document_type ?? (f.document_type as string),
        effective_date: effective_date === undefined ? day(f.effective_date) : effective_date,
        expiry_date: expiry_date === undefined ? day(f.expiry_date) : expiry_date,
        obligation_id: obligation_id === undefined ? ((f.obligation_id as string | null) ?? null) : obligation_id,
      };
      if (next.effective_date && next.expiry_date && next.expiry_date < next.effective_date) return fail("The expiry date is before the effective date");
      if (next.obligation_id && !(await obligationOf(db, entity_id, next.obligation_id))) return fail("That secretarial obligation isn't this entity's");
      const before = { document_type: f.document_type, effective_date: day(f.effective_date), expiry_date: day(f.expiry_date), obligation_id: f.obligation_id ?? null };
      const changes = Object.fromEntries(Object.entries(next).filter(([k, v]) => (before as Record<string, unknown>)[k] !== v).map(([k, v]) => [k, { from: (before as Record<string, unknown>)[k], to: v }]));
      if (!Object.keys(changes).length) return json({ updated: false, reason: "Nothing changed" });
      await db.query(`UPDATE ${T}.entity_files SET document_type = $2, effective_date = $3, expiry_date = $4, obligation_id = $5, updated_at = now() WHERE id = $1`, [
        file_id,
        next.document_type,
        next.effective_date,
        next.expiry_date,
        next.obligation_id,
      ]);
      await store.audit(user.id, "update_entity_document", file_id, { entity_id, changes });
      return json({ updated: true, document: toFile((await fileRow(db, entity_id, file_id))!) });
    },
  );

  server.registerTool(
    "share_entity_folder",
    {
      title: "Share a folder with sponsors",
      description:
        "Turns a folder's 'shared with sponsors' switch on or off: when on, the licence providers sponsoring this entity's products (approved sponsorships) read that folder and everything under it, and nothing else in the drive. Owners and admins of a workspace linked to the entity. Audited.",
      inputSchema: { entity_id: UUID, folder_id: UUID, shared: z.boolean() },
    },
    async ({ entity_id, folder_id, shared }) => {
      const a = await access(entity_id);
      if (!a) return fail(NOT_FOUND(entity_id));
      if (!a.write) return fail("Only the owners and admins of a workspace linked to this entity change its drive");
      const f = await folderRow(db, entity_id, folder_id);
      if (!f || f.deleted_at) return fail(`No folder with id '${folder_id}' in this entity's drive`);
      if ((f.shared_with_sponsors === true) === shared) return json({ changed: false, folder_id, shared });
      await db.query(`UPDATE ${T}.entity_folders SET shared_with_sponsors = $2 WHERE id = $1`, [folder_id, shared]);
      const { rows: sponsors } = await db.query(
        `SELECT DISTINCT e.name FROM ${T}.sponsorships s JOIN ${T}.entities e ON e.id = s.provider_entity_id WHERE s.builder_entity_id = $1 AND s.status = 'approved' ORDER BY e.name`,
        [entity_id],
      );
      await store.audit(user.id, "share_entity_folder", folder_id, { entity_id, name: f.name, shared, sponsors: sponsors.map((s) => s.name) });
      return json({ changed: true, folder_id, shared, sponsors_now: sponsors.map((s) => s.name) });
    },
  );

  server.registerTool(
    "request_entity_document_upload",
    {
      title: "Start uploading a document",
      description:
        "Starts an upload to a legal entity's drive: returns a link that stores one file (an HTTP PUT of exactly the file's bytes, with the Content-Type given) and works for a few minutes. Then call complete_entity_document_upload: Mynt checks what arrived (size, that its contents match its file type, its sha256, a malware scan when the server has one) and only then records the document. A file named like one already in the folder becomes its next version (the old versions are kept, and their details carry over unless you give new ones). The name's extension must be one this server takes, and the size within its limit (get_entity_overview's limits). Owners and admins of a workspace linked to the entity. Audited.",
      inputSchema: {
        entity_id: UUID,
        folder_id: UUID,
        name: NAME(200),
        size_bytes: z.number().int().min(1),
        document_type: z.enum(DOC_TYPE_IDS).optional().describe("What it is; a new document without one is 'other'"),
        effective_date: DATE.optional(),
        expiry_date: DATE.optional(),
        obligation_id: UUID.optional().describe("The secretarial obligation it evidences (the same entity's)"),
      },
    },
    async ({ entity_id, folder_id, name, size_bytes, document_type, effective_date, expiry_date, obligation_id }) => {
      const a = await access(entity_id);
      if (!a) return fail(NOT_FOUND(entity_id));
      if (!a.write) return fail("Only the owners and admins of a workspace linked to this entity change its drive");
      const docs = documents();
      if (!docs) return fail(`Entity documents aren't stored on this server yet: ${documentStoreMissing(env).join(", ")} must be set (Platform settings)`);
      const folder = await folderRow(db, entity_id, folder_id);
      if (!folder || folder.deleted_at) return fail(`No folder with id '${folder_id}' in this entity's drive`);
      const ext = extensionOf(name);
      const types = allowedFileTypes(env);
      if (!types.includes(ext)) return fail(`This server takes ${types.map((t) => `.${t}`).join(", ")} files; '${name}' isn't one`);
      const max = documentMaxBytes(env);
      if (size_bytes > max) return fail(`That file is ${(size_bytes / 1048576).toFixed(1)} MB; the most one document may be is ${max / 1048576} MB`);
      if (effective_date && expiry_date && expiry_date < effective_date) return fail("The expiry date is before the effective date");
      if (obligation_id && !(await obligationOf(db, entity_id, obligation_id))) return fail("That secretarial obligation isn't this entity's");
      await sweepUploads(store, docs, entity_id);
      const existing = (await db.query(`SELECT id, current_version FROM ${T}.entity_files WHERE folder_id = $1 AND lower(name) = lower($2) AND deleted_at IS NULL`, [folder_id, name])).rows[0];
      const fileId = existing ? (existing.id as string) : randomUUID();
      const version = existing ? Number(existing.current_version) + 1 : 1;
      const uploadId = randomUUID();
      const key = versionKey(entity_id, fileId, version, uploadId);
      const ttl = documentLinkSeconds(env);
      const url = await docs.uploadUrl(key, ttl);
      const expires = new Date(Date.now() + ttl * 1000).toISOString();
      const meta = { document_type: document_type ?? null, effective_date: effective_date ?? null, expiry_date: expiry_date ?? null, obligation_id: obligation_id ?? null };
      await db.query(
        `INSERT INTO ${T}.entity_uploads (id, entity_id, folder_id, file_id, version, name, file_type, size_bytes, meta, object_key, created_by, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
        [uploadId, entity_id, folder_id, fileId, version, name, ext, size_bytes, JSON.stringify(meta), key, user.id, expires],
      );
      await store.audit(user.id, "request_entity_document_upload", fileId, { entity_id, upload_id: uploadId, name, version, size_bytes });
      return json({
        upload_id: uploadId,
        file_id: fileId,
        version,
        new_version_of: existing ? fileId : null,
        upload: { method: "PUT", url, headers: { "Content-Type": FILE_TYPES[ext].content_type }, expires_at: expires },
        then: "complete_entity_document_upload with this upload_id once the PUT has finished",
      });
    },
  );

  server.registerTool(
    "complete_entity_document_upload",
    {
      title: "Finish uploading a document",
      description:
        "Records an uploaded document once Mynt has checked, on its own server, what arrived at the upload link: its size (within the limit and as declared), that its first bytes match its file type, its sha256, and a malware scan when the server has one (without one it's recorded 'not_scanned', plainly). A file that fails a check is removed and not recorded, and the answer says why. Owners and admins of a workspace linked to the entity. Audited.",
      inputSchema: { entity_id: UUID, upload_id: UUID },
    },
    async ({ entity_id, upload_id }) => {
      const a = await access(entity_id);
      if (!a) return fail(NOT_FOUND(entity_id));
      if (!a.write) return fail("Only the owners and admins of a workspace linked to this entity change its drive");
      const docs = documents();
      if (!docs) return fail(`Entity documents aren't stored on this server yet: ${documentStoreMissing(env).join(", ")} must be set`);
      const u = (await db.query(`SELECT * FROM ${T}.entity_uploads WHERE id = $1 AND entity_id = $2`, [upload_id, entity_id])).rows[0];
      if (!u) return fail(`No upload with id '${upload_id}' for this entity`);
      if (u.completed_at) return fail(`That upload was already ${u.outcome === "stored" ? "recorded" : `refused (${u.outcome})`}`);
      const key = u.object_key as string;
      if (!keyOfEntity(key, entity_id)) return fail("That upload isn't under this entity");
      if (Date.now() > new Date(u.expires_at as string).getTime() + 15 * 60_000) {
        await docs.delete(key).catch(() => undefined);
        await db.query(`UPDATE ${T}.entity_uploads SET completed_at = now(), outcome = 'expired' WHERE id = $1`, [upload_id]);
        return fail("That upload expired: start again with request_entity_document_upload");
      }
      const refuse = async (outcome: string, why: string, extra: Record<string, unknown> = {}) => {
        await docs.delete(key).catch(() => undefined);
        await db.query(`UPDATE ${T}.entity_uploads SET completed_at = now(), outcome = $2 WHERE id = $1`, [upload_id, outcome]);
        await store.audit(user.id, "entity_document_rejected", u.file_id as string, { entity_id, upload_id, name: u.name, outcome, ...extra });
        return fail(why);
      };
      const head = await docs.head(key);
      if (!head) return fail("Nothing has arrived at the upload link yet: PUT the file to it, then call this again");
      const max = documentMaxBytes(env);
      if (head.size > max) return refuse("too_large", `What arrived is ${(head.size / 1048576).toFixed(1)} MB, over the ${max / 1048576} MB limit: it was removed`);
      if (head.size !== Number(u.size_bytes)) return refuse("size_mismatch", `What arrived is ${head.size} bytes, not the ${u.size_bytes} declared: it was removed. Start again`);
      const body = await docs.read(key, max);
      if (!looksLike(u.file_type as string, body)) return refuse("wrong_type", `Its contents aren't a .${u.file_type} file: it was removed`);
      const scan = await scanBytes(body, env);
      if (scan.status === "infected") return refuse("infected", `The malware scan found ${scan.detail ?? "something"}: the file was removed and not recorded`, { scan: scan.detail });
      const sha = sha256Of(body);
      const meta = (u.meta ?? {}) as { document_type: string | null; effective_date: string | null; expiry_date: string | null; obligation_id: string | null };
      const fileId = u.file_id as string;
      const version = Number(u.version);
      try {
        await inTransaction(db, async (tx) => {
          if (version === 1) {
            const clash = (await tx.query(`SELECT 1 FROM ${T}.entity_files WHERE folder_id = $1 AND lower(name) = lower($2) AND deleted_at IS NULL`, [u.folder_id, u.name])).rows.length;
            if (clash) throw new Error("clash");
            await tx.query(
              `INSERT INTO ${T}.entity_files (id, entity_id, folder_id, name, document_type, effective_date, expiry_date, obligation_id, current_version, created_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 1, $9)`,
              [fileId, entity_id, u.folder_id, u.name, meta.document_type ?? "other", meta.effective_date, meta.expiry_date, meta.obligation_id, u.created_by],
            );
          } else {
            const moved = await tx.query(
              `UPDATE ${T}.entity_files SET current_version = $2, document_type = coalesce($3, document_type), effective_date = coalesce($4::date, effective_date), expiry_date = coalesce($5::date, expiry_date),
                 obligation_id = coalesce($6::uuid, obligation_id), updated_at = now() WHERE id = $1 AND current_version = $2 - 1 AND deleted_at IS NULL RETURNING id`,
              [fileId, version, meta.document_type, meta.effective_date, meta.expiry_date, meta.obligation_id],
            );
            if (!moved.rows.length) throw new Error("clash");
          }
          await tx.query(
            `INSERT INTO ${T}.entity_file_versions (file_id, version, entity_id, object_key, size_bytes, content_type, sha256, scan_status, scan_detail, uploaded_by) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
            [fileId, version, entity_id, key, head.size, FILE_TYPES[u.file_type as string].content_type, sha, scan.status, scan.detail, user.id],
          );
          await tx.query(`UPDATE ${T}.entity_uploads SET completed_at = now(), outcome = 'stored' WHERE id = $1`, [upload_id]);
        });
      } catch (e) {
        if ((e as Error).message !== "clash") throw e;
        return refuse("conflict", "The folder changed while you uploaded (another upload of the same name finished first): start again to add it as the next version");
      }
      await store.audit(user.id, "upload_entity_document", fileId, { entity_id, upload_id, name: u.name, version, size_bytes: head.size, sha256: sha, scan_status: scan.status });
      return json({ stored: true, document: toFile((await fileRow(db, entity_id, fileId))!), scan: { status: scan.status, detail: scan.detail } });
    },
  );

  server.registerTool(
    "get_entity_document_link",
    {
      title: "A short-lived link to a document",
      description:
        "A link that reads one version of one document (the current one unless you name a version) and stops working within minutes (get_entity_overview's limits.link_seconds). disposition inline opens it in the browser (for previews), attachment downloads it. Readers of the entity's drive, or a sponsor when its folder is shared with sponsors. Each link is audited.",
      inputSchema: { entity_id: UUID, file_id: UUID, version: z.number().int().min(1).optional(), disposition: z.enum(["inline", "attachment"]).default("attachment") },
      annotations: { readOnlyHint: true },
    },
    async ({ entity_id, file_id, version, disposition }) => {
      const a = await access(entity_id);
      if (!a) return fail(NOT_FOUND(entity_id));
      const f = await fileRow(db, entity_id, file_id);
      if (!f || (!a.read && !(await sharedFolderIds(db, entity_id)).has(f.folder_id as string))) return fail(`No document with id '${file_id}' in this entity's drive`);
      if (f.deleted_at && !a.admin) return fail("That document is deleted: restore it first");
      const docs = documents();
      if (!docs) return fail(`Entity documents aren't stored on this server yet: ${documentStoreMissing(env).join(", ")} must be set`);
      const v = (await db.query(`SELECT * FROM ${T}.entity_file_versions WHERE file_id = $1 AND version = $2`, [file_id, version ?? Number(f.current_version)])).rows[0];
      if (!v) return fail(`That document has no version ${version}`);
      if (v.purged_at) return fail("That version was purged: its contents are gone");
      const key = v.object_key as string;
      if (!keyOfEntity(key, entity_id)) return fail("That version isn't stored under this entity");
      const ttl = documentLinkSeconds(env);
      const safe = String(f.name).replace(/[^A-Za-z0-9 ._()-]/g, "_");
      const url = await docs.downloadUrl(key, ttl, { disposition: `${disposition}; filename="${safe}"`, contentType: v.content_type as string });
      const expires_at = new Date(Date.now() + ttl * 1000).toISOString();
      await store.audit(user.id, "entity_document_link", file_id, { entity_id, version: Number(v.version), disposition, as: a.read ? (a.admin && !a.member && !a.write ? "admin" : "reader") : "sponsor" });
      return json({ url, expires_at, expires_in_seconds: ttl, version: Number(v.version), name: f.name, content_type: v.content_type, scan_status: v.scan_status });
    },
  );

  server.registerTool(
    "list_entity_drive_activity",
    {
      title: "A legal entity's drive and calendar trail",
      description:
        "Everything done to a legal entity's drive and secretarial calendar, newest first, from the audit trail: links to workspaces, folders made, renamed, moved, shared and deleted, documents uploaded (each version), changed, deleted, restored, purged and refused, download links handed out, and obligations added, changed and marked done. Readers of the entity (not sponsors).",
      inputSchema: { entity_id: UUID, limit: z.number().int().min(1).max(500).default(100) },
      annotations: { readOnlyHint: true },
    },
    async ({ entity_id, limit }) => {
      const a = await access(entity_id);
      if (!a || !a.read) return fail(NOT_FOUND(entity_id));
      const { rows } = await db.query(
        `SELECT l.action, l.target, l.details, l.created_at, l.actor_id, u.name AS actor FROM ${T}.audit_log l LEFT JOIN ${T}.users u ON u.id = l.actor_id
          WHERE l.details->>'entity_id' = $1 OR (l.target = $1 AND l.action = 'entity_drive_created') ORDER BY l.created_at DESC, l.seq DESC LIMIT $2`,
        [entity_id, limit],
      );
      return json({ entity_id, events: rows.map((r) => ({ at: iso(r.created_at), action: r.action, target: r.target, actor: r.actor_id ? { user_id: r.actor_id, name: r.actor ?? null } : null, details: r.details })) });
    },
  );

  server.registerTool(
    "list_entity_document_types",
    {
      title: "Document types",
      description: "Mynt's fixed list of what a legal entity's document can be (schemas/entity-drive/document-types.json), each with the default folder it usually goes in, and the default folders a new entity's drive starts with.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => json({ version: DRIVE.version, document_types: DOCUMENT_TYPES, default_folders: DEFAULT_FOLDERS }),
  );
}

// Uploads whose link expired without being completed: their object (if anything arrived) is deleted.
export async function sweepUploads(store: Store, docs: DocumentStore, entityId: string | null = null): Promise<number> {
  const { rows } = await store.db.query(
    `UPDATE ${T}.entity_uploads SET completed_at = now(), outcome = 'expired' WHERE completed_at IS NULL AND expires_at < now() - interval '15 minutes' AND ($1::uuid IS NULL OR entity_id = $1) RETURNING object_key, entity_id::text AS entity_id`,
    [entityId],
  );
  for (const r of rows) if (keyOfEntity(r.object_key as string, r.entity_id as string)) await docs.delete(r.object_key as string).catch(() => undefined);
  return rows.length;
}

// ---- secretarial counts, shared with secretarial.ts ----

/** The SQL for an obligation's status, from its row `o` (and whether it has ever been done). */
export const STATUS_SQL = (o: string) => `CASE
  WHEN ${o}.not_applicable THEN 'not_applicable'
  WHEN ${o}.next_due IS NOT NULL AND ${o}.next_due < current_date THEN 'overdue'
  WHEN ${o}.next_due IS NOT NULL AND ${o}.next_due <= current_date + ${EXPIRING_DAYS} THEN 'due'
  WHEN ${o}.next_due IS NULL AND EXISTS (SELECT 1 FROM ${T}.secretarial_completions c WHERE c.obligation_id = ${o}.id) THEN 'done'
  ELSE 'upcoming' END`;

export async function secretarialCounts(db: Pick<Db, "query">, entityId: string) {
  const { rows } = await db.query(`SELECT ${STATUS_SQL("o")} AS status, count(*)::int AS n FROM ${T}.secretarial_obligations o WHERE o.entity_id = $1 AND o.retired_at IS NULL GROUP BY 1`, [entityId]);
  const by = Object.fromEntries(rows.map((r) => [r.status as string, Number(r.n)]));
  return { total: rows.reduce((n, r) => n + Number(r.n), 0), upcoming: by.upcoming ?? 0, due: by.due ?? 0, overdue: by.overdue ?? 0, done: by.done ?? 0, not_applicable: by.not_applicable ?? 0 };
}
