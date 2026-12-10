// Where legal entities' documents are kept (entity-drive.ts): S3-compatible object storage, through the same adapter
// as the image store (image-stores/object-storage.ts), in a bucket of its own (ENTITY_DOCS_BUCKET) used for nothing
// else, reached with an access key of its own (ENTITY_DOCS_ACCESS_KEY_ID, ENTITY_DOCS_SECRET_ACCESS_KEY in the key
// vault). The image store's access key is never used here, and this one is never used for images. The address and
// region (ENTITY_DOCS_ENDPOINT, ENTITY_DOCS_REGION) fall back to the image store's when not set, since one object
// storage account is the common case; the keys never fall back. Provider names appear only in the adapter.
//
// Inside the bucket every object's key is made by Mynt from database ids, never from a name someone typed:
// `entities/<entity id>/files/<file id>/v<version>-<upload id>`. A key is checked against its entity's prefix before
// any link is made for it, so a link Mynt hands out reads (or, for an upload, writes) one object of one entity, and
// expires within minutes (ENTITY_DOCS_LINK_MINUTES). The bucket's access key stays on Mynt's server.
//
// What arrives through an upload link is checked on Mynt's server before it counts: its size against the limit
// (ENTITY_DOCS_MAX_MB), its first bytes against its file type (ENTITY_DOCS_TYPES), its sha256 taken, and, when the
// server has a ClamAV daemon (ENTITY_DOCS_SCANNER, free and open source), scanned for malware. Without one, every
// version is recorded "not_scanned", and the Studio says so.
import { createHash } from "node:crypto";
import { connect } from "node:net";
import { ObjectStorageImageStore } from "./image-stores/object-storage.js";
import { operationalSetting } from "./platform-settings.js";
import { platformSecret } from "./platform-keys.js";

export interface DocumentStore {
  readonly kind: string;
  head(key: string): Promise<{ size: number; content_type?: string | null } | null>;
  read(key: string, maxBytes: number): Promise<Buffer>;
  downloadUrl(key: string, ttlSeconds: number, response?: { disposition?: string; contentType?: string }): Promise<string>;
  uploadUrl(key: string, ttlSeconds: number): Promise<string>;
  delete(key: string): Promise<void>;
}

// Each file type a document may be: its extension, the content type it is stored and served as, and how its first
// bytes look (null: text, which must hold no NUL byte).
export const FILE_TYPES: Record<string, { content_type: string; magic: number[][] | null; preview: boolean }> = {
  pdf: { content_type: "application/pdf", magic: [[0x25, 0x50, 0x44, 0x46]], preview: true },
  png: { content_type: "image/png", magic: [[0x89, 0x50, 0x4e, 0x47]], preview: true },
  jpg: { content_type: "image/jpeg", magic: [[0xff, 0xd8, 0xff]], preview: true },
  jpeg: { content_type: "image/jpeg", magic: [[0xff, 0xd8, 0xff]], preview: true },
  docx: { content_type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", magic: [[0x50, 0x4b, 0x03, 0x04]], preview: false },
  xlsx: { content_type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", magic: [[0x50, 0x4b, 0x03, 0x04]], preview: false },
  csv: { content_type: "text/csv", magic: null, preview: false },
  txt: { content_type: "text/plain", magic: null, preview: false },
};
export const DEFAULT_FILE_TYPES = "pdf,png,jpg,jpeg,docx,xlsx,csv,txt";

// The documents' own access key, in the key vault. Never the image store's: there is no fallback to it.
export const ENTITY_DOCS_KEYS = ["ENTITY_DOCS_ACCESS_KEY_ID", "ENTITY_DOCS_SECRET_ACCESS_KEY"] as const;

const setting = (key: string, env: NodeJS.ProcessEnv) => (operationalSetting(key, env) ?? "").trim();
/** The documents store's address: its own (ENTITY_DOCS_ENDPOINT), else the image store's; "" when neither is set. */
const documentEndpoint = (env: NodeJS.ProcessEnv) => setting("ENTITY_DOCS_ENDPOINT", env) || setting("IMAGE_STORE_ENDPOINT", env);
/** The region its requests are signed for: its own (ENTITY_DOCS_REGION), else the image store's, else us-east-1. */
const documentRegion = (env: NodeJS.ProcessEnv) => setting("ENTITY_DOCS_REGION", env) || setting("IMAGE_STORE_REGION", env) || "us-east-1";

/** The extension of a file name, lower case, or "" when it has none. */
export const extensionOf = (name: string) => (/\.([A-Za-z0-9]{1,8})$/.exec(name)?.[1] ?? "").toLowerCase();

/** The file types documents may be (ENTITY_DOCS_TYPES), only those Mynt knows how to check. */
export function allowedFileTypes(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = (operationalSetting("ENTITY_DOCS_TYPES", env) ?? "").trim() || DEFAULT_FILE_TYPES;
  return [...new Set(raw.split(",").map((s) => s.trim().toLowerCase()))].filter((t) => t in FILE_TYPES);
}

/** The largest one document may be, in bytes (ENTITY_DOCS_MAX_MB, default 25 MB, at most 200). */
export function documentMaxBytes(env: NodeJS.ProcessEnv = process.env): number {
  const mb = Number(operationalSetting("ENTITY_DOCS_MAX_MB", env) ?? 25);
  return (Number.isFinite(mb) && mb >= 1 ? Math.min(Math.floor(mb), 200) : 25) * 1024 * 1024;
}

/** How long a document link works, in seconds (ENTITY_DOCS_LINK_MINUTES, default 5, between 1 and 15 minutes). */
export function documentLinkSeconds(env: NodeJS.ProcessEnv = process.env): number {
  const m = Number(operationalSetting("ENTITY_DOCS_LINK_MINUTES", env) ?? 5);
  return (Number.isFinite(m) && m >= 1 ? Math.min(Math.floor(m), 15) : 5) * 60;
}

/**
 * What is missing for entity documents to be stored, by name (settings first, then keys); empty when configured. The
 * address is missing only when neither ENTITY_DOCS_ENDPOINT nor the image store's address is set, and is then named by
 * the documents' own setting. The keys are only ever the documents' own.
 */
export function documentStoreMissing(env: NodeJS.ProcessEnv = process.env): string[] {
  return [
    ...(documentEndpoint(env) ? [] : ["ENTITY_DOCS_ENDPOINT"]),
    ...(setting("ENTITY_DOCS_BUCKET", env) ? [] : ["ENTITY_DOCS_BUCKET"]),
    ...ENTITY_DOCS_KEYS.filter((k) => !platformSecret(k, env)),
  ];
}

/** The document store this server is set up with, or null (then nothing can be uploaded, and every answer says so). */
export function documentStoreFromEnv(env: NodeJS.ProcessEnv = process.env): DocumentStore | null {
  if (documentStoreMissing(env).length) return null;
  const store = new ObjectStorageImageStore({
    endpoint: documentEndpoint(env),
    bucket: setting("ENTITY_DOCS_BUCKET", env),
    region: documentRegion(env),
    accessKeyId: platformSecret("ENTITY_DOCS_ACCESS_KEY_ID", env)!,
    secretAccessKey: platformSecret("ENTITY_DOCS_SECRET_ACCESS_KEY", env)!,
  });
  return store;
}

// ---- object keys ----

export const entityPrefix = (entityId: string) => `entities/${entityId}/`;
export const versionKey = (entityId: string, fileId: string, version: number, uploadId: string) => `${entityPrefix(entityId)}files/${fileId}/v${version}-${uploadId}`;
/** Whether `key` is one of this entity's objects: checked before any link is made for it. */
export const keyOfEntity = (key: string, entityId: string) => key.startsWith(entityPrefix(entityId)) && !key.includes("..") && /^[A-Za-z0-9/._-]+$/.test(key);

// ---- checking what was uploaded ----

/** Whether the bytes look like the file type their name says (pdf starts %PDF, a png with its signature, …). */
export function looksLike(type: string, head: Buffer): boolean {
  const t = FILE_TYPES[type];
  if (!t) return false;
  if (!t.magic) return !head.subarray(0, 8192).includes(0);
  return t.magic.some((m) => m.every((b, i) => head[i] === b));
}

export const sha256Of = (b: Buffer) => createHash("sha256").update(b).digest("hex");

export type ScanResult = { status: "clean" | "infected" | "scan_failed" | "not_scanned"; detail: string | null };

/** The malware scanner this server has: a ClamAV daemon (clamd) on a local socket path or a TCP port, or none. */
export function scannerFromEnv(env: NodeJS.ProcessEnv = process.env): { kind: "clamd"; path?: string; host?: string; port?: number } | null {
  const raw = (operationalSetting("ENTITY_DOCS_SCANNER", env) ?? "").trim();
  if (!raw || raw === "none") return null;
  const m = /^clamd:(?:(\/[A-Za-z0-9/._-]+)|([A-Za-z0-9.-]+|\[[0-9a-fA-F:]+\]):(\d{1,5}))$/.exec(raw);
  if (!m) return null;
  return m[1] ? { kind: "clamd", path: m[1] } : { kind: "clamd", host: m[2].replace(/^\[|\]$/g, ""), port: Number(m[3]) };
}

/**
 * Scans the bytes with clamd's INSTREAM command (the bytes in chunks, each with its length, then a zero length):
 * "stream: OK" is clean, "… FOUND" infected. Without a scanner the result is "not_scanned", never "clean".
 */
export async function scanBytes(body: Buffer, env: NodeJS.ProcessEnv = process.env, timeoutMs = 60_000): Promise<ScanResult> {
  const s = scannerFromEnv(env);
  if (!s) return { status: "not_scanned", detail: "No malware scanner is set up on this server (ENTITY_DOCS_SCANNER)" };
  return new Promise<ScanResult>((resolve) => {
    const sock = s.path ? connect(s.path) : connect(s.port!, s.host!);
    const out: Buffer[] = [];
    let done = false;
    const finish = (r: ScanResult) => {
      if (done) return;
      done = true;
      sock.destroy();
      resolve(r);
    };
    sock.setTimeout(timeoutMs, () => finish({ status: "scan_failed", detail: "The scanner didn't answer in time" }));
    sock.on("error", (e) => finish({ status: "scan_failed", detail: `The scanner couldn't be reached (${(e as NodeJS.ErrnoException).code ?? "error"})` }));
    sock.on("data", (c: Buffer) => out.push(c));
    sock.on("end", () => {
      const answer = Buffer.concat(out).toString("utf8").replace(/\0/g, "").trim();
      if (/:\s*OK$/.test(answer)) finish({ status: "clean", detail: null });
      else if (/FOUND$/.test(answer)) finish({ status: "infected", detail: answer.replace(/^stream:\s*/, "").replace(/\s*FOUND$/, "").slice(0, 200) });
      else finish({ status: "scan_failed", detail: `The scanner answered: ${answer.slice(0, 200) || "nothing"}` });
    });
    sock.on("connect", () => {
      sock.write("zINSTREAM\0");
      const CHUNK = 64 * 1024;
      for (let i = 0; i < body.length; i += CHUNK) {
        const part = body.subarray(i, i + CHUNK);
        const len = Buffer.alloc(4);
        len.writeUInt32BE(part.length);
        sock.write(len);
        sock.write(part);
      }
      sock.write(Buffer.alloc(4));
    });
  });
}
