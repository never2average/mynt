// Legal entities a workspace acts for (Settings → Entities, and each entity's page), as Mynt describes them
// (core/src/entity-drive.ts, core/src/secretarial.ts): read defensively, so a field Mynt doesn't send is "not known",
// never a 0 or a guess. Shared by the routes, the pages and the tests.

export const ENTITY_TABS = ["documents", "secretarial", "licences", "members"] as const;
export type EntityTab = (typeof ENTITY_TABS)[number];
export const ENTITY_TAB_LABELS: Record<EntityTab, string> = { documents: "Documents", secretarial: "Secretarial", licences: "Licences", members: "Members" };
export const entityTabOf = (v: unknown): EntityTab => (ENTITY_TABS.includes(v as EntityTab) ? (v as EntityTab) : "documents");

export const NOT_MEASURED = "Not measured";
export const NOT_SET = "Not set";

export const OBLIGATION_STATUSES = ["overdue", "due", "upcoming", "done", "not_applicable"] as const;
export type ObligationStatus = (typeof OBLIGATION_STATUSES)[number];
export const OBLIGATION_STATUS_LABELS: Record<ObligationStatus, string> = { overdue: "Overdue", due: "Due", upcoming: "Upcoming", done: "Done", not_applicable: "Not applicable" };
export const FREQUENCIES = ["once", "monthly", "quarterly", "semiannual", "annual", "biennial", "as_needed"] as const;
export type Frequency = (typeof FREQUENCIES)[number];
export const FREQUENCY_LABELS: Record<Frequency, string> = { once: "Once", monthly: "Monthly", quarterly: "Quarterly", semiannual: "Twice a year", annual: "Every year", biennial: "Every two years", as_needed: "As needed" };
export const EXPIRY_STATES = ["expired", "expiring", "valid", "none"] as const;
export type ExpiryState = (typeof EXPIRY_STATES)[number];
export const EXPIRY_LABELS: Record<ExpiryState, string> = { expired: "Expired", expiring: "Expires within 30 days", valid: "In date", none: "No expiry" };
export const SCAN_LABELS: Record<string, string> = { not_scanned: "Not scanned", clean: "Scanned: clean", scan_failed: "Scan failed", infected: "Malware found" };

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === "object" && !Array.isArray(v) ? (v as Obj) : {});
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const bool = (v: unknown) => v === true;

export type DriveTotals = { folders: number | null; files: number | null; expired: number | null; expiring: number | null; storedBytes: number | null; notScanned: number | null };
export type SecretarialTotals = { total: number | null; overdue: number | null; due: number | null; upcoming: number | null; done: number | null; notApplicable: number | null };
export type DriveLimits = { configured: boolean; missing: string[]; maxBytes: number | null; fileTypes: string[]; linkSeconds: number | null; scan: "clamav" | "not_scanned" | null; scanWords: string | null };

const driveTotals = (v: unknown): DriveTotals | null => {
  if (!v || typeof v !== "object") return null;
  const d = obj(v);
  return { folders: num(d.folders), files: num(d.files), expired: num(d.expired), expiring: num(d.expiring), storedBytes: num(d.stored_bytes), notScanned: num(d.not_scanned) };
};
const secretarialTotals = (v: unknown): SecretarialTotals | null => {
  if (!v || typeof v !== "object") return null;
  const s = obj(v);
  return { total: num(s.total), overdue: num(s.overdue), due: num(s.due), upcoming: num(s.upcoming), done: num(s.done), notApplicable: num(s.not_applicable) };
};
export const limitsOf = (v: unknown): DriveLimits => {
  const l = obj(v);
  const storage = obj(l.storage);
  const scan = l.malware_scan === "clamav" || l.malware_scan === "not_scanned" ? l.malware_scan : null;
  return {
    configured: bool(storage.configured),
    missing: arr(storage.missing).filter((x): x is string => typeof x === "string"),
    maxBytes: num(l.max_bytes),
    fileTypes: arr(l.file_types).filter((x): x is string => typeof x === "string"),
    linkSeconds: num(l.link_seconds),
    scan,
    scanWords: str(l.malware_scan_words),
  };
};

// ---- Settings → Entities ----

export type WorkspaceEntity = {
  entityId: string;
  name: string;
  legalForm: string | null;
  status: string | null;
  linkedAt: string | null;
  linkedBy: string | null;
  canRead: boolean;
  canWrite: boolean;
  drive: DriveTotals | null;
  secretarial: SecretarialTotals | null;
};
export type WorkspaceEntities = { entities: WorkspaceEntity[]; ownFirm: { entityId: string; name: string } | null; anyFirm: boolean; limits: DriveLimits };

export function fromWorkspaceEntities(raw: unknown): WorkspaceEntities {
  const r = obj(raw);
  const can = obj(r.can_link);
  const own = obj(can.own_firm);
  return {
    entities: arr(r.entities).flatMap((x) => {
      const e = obj(x);
      const entityId = str(e.entity_id);
      if (!entityId) return [];
      return [
        {
          entityId,
          name: str(e.name) ?? "Unnamed entity",
          legalForm: str(e.legal_form),
          status: str(e.status),
          linkedAt: str(e.linked_at),
          linkedBy: str(e.linked_by),
          canRead: bool(e.can_read),
          canWrite: bool(e.can_write),
          drive: driveTotals(e.drive),
          secretarial: secretarialTotals(e.secretarial),
        },
      ];
    }),
    ownFirm: str(own.entity_id) ? { entityId: own.entity_id as string, name: str(own.name) ?? "Your firm" } : null,
    anyFirm: bool(can.any_firm),
    limits: limitsOf(r.limits),
  };
}

// ---- an entity's page ----

export type EntityMember = { userId: string; name: string | null; roles: string[] };
export type EntityLicence = { id: string; region: string | null; regulator: string | null; licenceType: string | null; jurisdiction: string | null; registrationNumber: string | null; status: string | null; validFrom: string | null; validTo: string | null };
export type EntityOverview = {
  id: string;
  name: string;
  legalForm: string | null;
  incorporation: string | null;
  identifiers: string[];
  status: string | null;
  you: { read: boolean; write: boolean; admin: boolean; member: boolean; sponsorOnly: boolean };
  workspaces: { id: string; name: string }[];
  drive: DriveTotals | null;
  secretarial: SecretarialTotals | null;
  members: EntityMember[] | null; // null: not shown to this caller
  licences: EntityLicence[] | null;
  limits: DriveLimits;
};

export function fromEntityOverview(raw: unknown): EntityOverview | null {
  const r = obj(raw);
  const e = obj(r.entity);
  const id = str(e.id);
  if (!id) return null;
  const you = obj(r.you);
  const inc = obj(e.incorporation);
  return {
    id,
    name: str(e.name) ?? "Unnamed entity",
    legalForm: str(e.legal_form),
    incorporation: str(inc.country) ? [str(inc.subdivision), str(inc.country)?.toUpperCase(), str(inc.date)].filter(Boolean).join(", ") : null,
    identifiers: arr(e.identifiers).flatMap((x) => {
      const i = obj(x);
      return str(i.scheme) && str(i.value) ? [`${i.scheme}: ${i.value}`] : [];
    }),
    status: str(e.status),
    you: { read: bool(you.read), write: bool(you.write), admin: bool(you.admin), member: bool(you.member), sponsorOnly: bool(you.sponsor_only) },
    workspaces: arr(r.workspaces).flatMap((x) => (str(obj(x).id) ? [{ id: obj(x).id as string, name: str(obj(x).name) ?? "Workspace" }] : [])),
    drive: driveTotals(r.drive),
    secretarial: secretarialTotals(r.secretarial),
    members: Array.isArray(r.members)
      ? r.members.flatMap((x) => {
          const m = obj(x);
          return str(m.user_id) ? [{ userId: m.user_id as string, name: str(m.name), roles: arr(m.roles).filter((v): v is string => typeof v === "string") }] : [];
        })
      : null,
    licences: Array.isArray(r.licences)
      ? r.licences.flatMap((x) => {
          const l = obj(x);
          return str(l.id)
            ? [{ id: l.id as string, region: str(l.region), regulator: str(l.regulator_id), licenceType: str(l.licence_type), jurisdiction: str(l.jurisdiction), registrationNumber: str(l.registration_number), status: str(l.status), validFrom: str(l.valid_from), validTo: str(l.valid_to) }]
            : [];
        })
      : null,
    limits: limitsOf(r.limits),
  };
}

// ---- the drive ----

export type DocumentType = { id: string; label: string; folder: string | null };
export type DriveFolder = { id: string; name: string; parentId: string | null; shared: boolean; sharedHere: boolean; folders: number | null; files: number | null; deletedAt: string | null; isDefault: boolean };
export type DriveFile = {
  id: string;
  name: string;
  folderId: string;
  path: string | null;
  type: string;
  typeLabel: string;
  effective: string | null;
  expiry: string | null;
  expiryState: ExpiryState;
  obligation: { id: string; title: string | null } | null;
  version: number | null;
  size: number | null;
  contentType: string | null;
  preview: boolean;
  scan: string | null;
  uploadedBy: string | null;
  uploadedAt: string | null;
  deletedAt: string | null;
  deleteReason: string | null;
  purged: boolean;
};
export type DriveListing = {
  folder: DriveFolder | null;
  breadcrumb: { id: string; name: string }[];
  folders: DriveFolder[];
  files: DriveFile[];
  search: boolean;
  write: boolean;
  sponsorOnly: boolean;
};

const toFolder = (x: unknown): DriveFolder | null => {
  const f = obj(x);
  const id = str(f.id);
  if (!id) return null;
  return { id, name: str(f.name) ?? "Folder", parentId: str(f.parent_id), shared: bool(f.shared), sharedHere: bool(f.shared_with_sponsors), folders: num(f.folders), files: num(f.files), deletedAt: str(f.deleted_at), isDefault: Boolean(str(f.default_key)) };
};
export const toDriveFile = (x: unknown): DriveFile | null => {
  const f = obj(x);
  const id = str(f.id);
  if (!id) return null;
  const by = obj(f.uploaded_by);
  const ob = obj(f.obligation);
  const exp = EXPIRY_STATES.includes(f.expiry_state as ExpiryState) ? (f.expiry_state as ExpiryState) : "none";
  return {
    id,
    name: str(f.name) ?? "Document",
    folderId: str(f.folder_id) ?? "",
    path: str(f.path),
    type: str(f.document_type) ?? "other",
    typeLabel: str(f.document_type_label) ?? str(f.document_type) ?? "Other",
    effective: str(f.effective_date),
    expiry: str(f.expiry_date),
    expiryState: exp,
    obligation: str(ob.id) ? { id: ob.id as string, title: str(ob.title) } : null,
    version: num(f.version),
    size: num(f.size_bytes),
    contentType: str(f.content_type),
    preview: bool(f.preview),
    scan: str(f.scan_status),
    uploadedBy: str(by.name),
    uploadedAt: str(f.uploaded_at),
    deletedAt: str(f.deleted_at),
    deleteReason: str(f.delete_reason),
    purged: bool(f.purged),
  };
};

export function fromDriveListing(raw: unknown): DriveListing {
  const r = obj(raw);
  const you = obj(r.you);
  return {
    folder: toFolder(r.folder),
    breadcrumb: arr(r.breadcrumb).flatMap((x) => (str(obj(x).id) ? [{ id: obj(x).id as string, name: str(obj(x).name) ?? "Folder" }] : [])),
    folders: arr(r.folders).map(toFolder).filter((f): f is DriveFolder => Boolean(f)),
    files: arr(r.files).map(toDriveFile).filter((f): f is DriveFile => Boolean(f)),
    search: Boolean(r.search),
    write: bool(you.write),
    sponsorOnly: bool(you.sponsor_only),
  };
}

export const fromDocumentTypes = (raw: unknown): DocumentType[] =>
  arr(obj(raw).document_types).flatMap((x) => {
    const t = obj(x);
    return str(t.id) ? [{ id: t.id as string, label: str(t.label) ?? (t.id as string), folder: str(t.folder) }] : [];
  });

export type DocumentVersion = { version: number; size: number | null; sha256: string | null; scan: string | null; scanDetail: string | null; uploadedBy: string | null; uploadedAt: string | null; purged: boolean };
export type DocumentDetail = { document: DriveFile; versions: DocumentVersion[]; history: { at: string | null; action: string; actor: string | null }[] | null };
export function fromDocumentDetail(raw: unknown): DocumentDetail | null {
  const r = obj(raw);
  const document = toDriveFile(r.document);
  if (!document) return null;
  return {
    document,
    versions: arr(r.versions).flatMap((x) => {
      const v = obj(x);
      const n = num(v.version);
      return n ? [{ version: n, size: num(v.size_bytes), sha256: str(v.sha256), scan: str(v.scan_status), scanDetail: str(v.scan_detail), uploadedBy: str(obj(v.uploaded_by).name), uploadedAt: str(v.uploaded_at), purged: bool(v.purged) }] : [];
    }),
    history: Array.isArray(r.history) ? r.history.map((x) => ({ at: str(obj(x).at), action: str(obj(x).action) ?? "", actor: str(obj(x).actor) })) : null,
  };
}

// ---- the secretarial calendar ----

export type ObligationType = { id: string; name: string; description: string; category: string; frequency: Frequency; authorityHint: string };
export type Obligation = {
  id: string;
  typeId: string;
  typeName: string;
  title: string;
  authority: string | null;
  jurisdiction: string | null;
  frequency: Frequency;
  dueRule: string | null;
  nextDue: string | null;
  status: ObligationStatus;
  responsible: { userId: string; name: string | null } | null;
  notes: string | null;
  lastDone: { doneOn: string | null; note: string | null; by: string | null } | null;
  evidence: { fileId: string; name: string; deleted: boolean }[];
};
export type Secretarial = { obligations: Obligation[]; write: boolean; totals: Record<ObligationStatus, number | null> };

const freq = (v: unknown): Frequency => (FREQUENCIES.includes(v as Frequency) ? (v as Frequency) : "as_needed");
export function fromSecretarial(raw: unknown): Secretarial {
  const r = obj(raw);
  const t = obj(r.totals);
  return {
    write: bool(obj(r.you).write),
    totals: Object.fromEntries(OBLIGATION_STATUSES.map((s) => [s, num(t[s])])) as Record<ObligationStatus, number | null>,
    obligations: arr(r.obligations).flatMap((x) => {
      const o = obj(x);
      const id = str(o.id);
      if (!id) return [];
      const type = obj(o.type);
      const resp = obj(o.responsible);
      const last = o.last_done ? obj(o.last_done) : null;
      return [
        {
          id,
          typeId: str(type.id) ?? "other",
          typeName: str(type.name) ?? "Obligation",
          title: str(o.title) ?? str(type.name) ?? "Obligation",
          authority: str(o.authority),
          jurisdiction: str(o.jurisdiction),
          frequency: freq(o.frequency),
          dueRule: str(o.due_rule),
          nextDue: str(o.next_due),
          status: OBLIGATION_STATUSES.includes(o.status as ObligationStatus) ? (o.status as ObligationStatus) : "upcoming",
          responsible: str(resp.user_id) ? { userId: resp.user_id as string, name: str(resp.name) } : null,
          notes: str(o.notes),
          lastDone: last ? { doneOn: str(last.done_on), note: str(last.note), by: str(last.recorded_by) } : null,
          evidence: arr(o.evidence).flatMap((e) => (str(obj(e).file_id) ? [{ fileId: obj(e).file_id as string, name: str(obj(e).name) ?? "Document", deleted: bool(obj(e).deleted) }] : [])),
        },
      ];
    }),
  };
}
export const fromObligationTypes = (raw: unknown): ObligationType[] =>
  arr(obj(raw).types).flatMap((x) => {
    const t = obj(x);
    return str(t.id) ? [{ id: t.id as string, name: str(t.name) ?? (t.id as string), description: str(t.description) ?? "", category: str(t.category) ?? "other", frequency: freq(t.default_frequency), authorityHint: str(t.authority_hint) ?? "" }] : [];
  });

// ---- words ----

/** "2.4 MB", "830 KB", "120 bytes"; "Not measured" when Mynt didn't say. */
export function sizeOf(bytes: number | null | undefined): string {
  if (bytes == null || !Number.isFinite(bytes)) return NOT_MEASURED;
  if (bytes < 1024) return `${bytes} bytes`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1048576).toFixed(1)} MB`;
}
/** A count Mynt gave, or "Not measured". */
export const countOf = (n: number | null | undefined) => (n == null ? NOT_MEASURED : String(n));

/** What still has to be set for documents to be stored, in words for the toolbar's note. */
export const storageWords = (l: DriveLimits) =>
  l.configured ? null : `Uploads aren't set up on this Mynt yet: a Mynt admin sets ${l.missing.length ? l.missing.join(", ") : "the document store"} in Platform settings.`;

export const isUuid = (v: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);
