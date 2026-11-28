// A build's release: the images Mynt built once while verifying it, kept by digest in the image store, with the
// manifest Mynt signed, the signed SLSA provenance and, once the build passed, the signed verification summary.
//
// Who writes what, in order:
//   recordImages    right after the image stage (before any of the app's code runs on the verification machine):
//                   Mynt's own copy of what was built, listed and scanned. Every later record is made from this
//                   copy, never from the file in the sandbox, which the app's tests could rewrite.
//   storeRelease    Mynt's server streams each exported archive out of the sandbox into the image store and hashes
//                   it on the way. The digest on record is that hash; an archive whose bytes don't hash to what the
//                   image stage reported is refused and removed.
//   signRelease     when Mynt's checks have finished: the manifest and the provenance, signed in the confidential host.
//   finaliseRelease when the build ended verified: the verification summary. Only then can hosting run it.
//   collectImages   retention: what nothing can run any more is removed from the store.
import { createHash } from "node:crypto";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ConfidentialHost } from "./confidential/host.js";
import type { Db } from "./db.js";
import { BUILD_POLICY_REF } from "./build-policy.js";
import { imageKey, IMAGE_PREFIX, sbomKey, buildPrefix, type ImageStore } from "./image-store.js";
import {
  envelopePayloadSha256,
  openEnvelope,
  parseManifest,
  provenanceStatement,
  releaseKey,
  releaseKeyFromRaw,
  releaseManifest,
  signManifest,
  signStatement,
  SLSA_BUILD_LEVEL,
  SLSA_PROVENANCE_TYPE,
  verificationSummary,
  verifyBlob,
  type BlobSignature,
  type DsseEnvelope,
  type ManifestFile,
  type ReleaseCheck,
  type ReleaseImage,
  type ReleaseKey,
} from "./release.js";
import type { SandboxHost } from "./sandbox-host.js";

const T = "financial_products";

export const BUILD_RELEASES_DDL = `
  -- What Mynt built once while verifying a build, and what it signed about it (build-releases.ts).
  CREATE TABLE IF NOT EXISTS ${T}.build_releases (
    build_id uuid PRIMARY KEY REFERENCES ${T}.build_runs(id) ON DELETE CASCADE,
    app_id uuid,
    source_sha256 text NOT NULL,
    -- Mynt's copy of the image stage's result, read back as soon as the stage ended.
    images_report jsonb,
    -- Each image as stored: its archive's digest, size and key, its own digest, its SBOM and scan.
    images jsonb NOT NULL DEFAULT '[]',
    -- The app's Compose file as it is in the verified source: { file, sha256, text }.
    compose jsonb,
    stored boolean NOT NULL DEFAULT false,
    bytes bigint,
    manifest text,
    manifest_signature jsonb,
    provenance jsonb,
    summary jsonb,
    key_id text,
    public_key text,
    -- What cosign said about the signatures, in the verification sandbox.
    tool_check jsonb,
    problem text,
    signed_at timestamptz,
    released_at timestamptz,
    collected_at timestamptz,
    collected_reason text,
    created_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS build_releases_app_idx ON ${T}.build_releases (app_id, created_at DESC);
`;

export interface ImagesReport {
  applicable?: boolean;
  built?: boolean;
  exported?: boolean;
  compose_file?: string | null;
  compose?: { file: string; sha256: string; text: string } | null;
  coverage?: string;
  images?: Record<string, unknown>[];
  skipped?: { service: string; reason: string }[];
  problems?: string[];
  check?: { status: "pass" | "fail" | "warn"; detail: string };
  sbom?: { ok: boolean; detail: string; missing: string[] };
  generated_at?: string;
}

export interface BuildRelease {
  build_id: string;
  app_id: string | null;
  source_sha256: string;
  images_report: ImagesReport | null;
  images: ReleaseImage[];
  compose: { file: string; sha256: string; text: string } | null;
  stored: boolean;
  bytes: number | null;
  manifest: string | null;
  manifest_signature: BlobSignature | null;
  provenance: DsseEnvelope | null;
  summary: DsseEnvelope | null;
  key_id: string | null;
  public_key: string | null;
  tool_check: { ok: boolean; detail: string; tool: string; tool_version: string; archives?: number } | null;
  problem: string | null;
  signed_at: string | null;
  released_at: string | null;
  collected_at: string | null;
  collected_reason: string | null;
  created_at: string;
}

const iso = (v: unknown) => (v == null ? null : new Date(v as string).toISOString());
const obj = <V>(v: unknown): V | null => (v == null ? null : ((typeof v === "string" ? JSON.parse(v) : v) as V));
const toRelease = (r: Record<string, unknown>): BuildRelease => ({
  build_id: String(r.build_id),
  app_id: (r.app_id as string | null) ?? null,
  source_sha256: String(r.source_sha256),
  images_report: obj<ImagesReport>(r.images_report),
  images: obj<ReleaseImage[]>(r.images) ?? [],
  compose: obj(r.compose),
  stored: !!r.stored,
  bytes: r.bytes == null ? null : Number(r.bytes),
  manifest: (r.manifest as string | null) ?? null,
  manifest_signature: obj(r.manifest_signature),
  provenance: obj(r.provenance),
  summary: obj(r.summary),
  key_id: (r.key_id as string | null) ?? null,
  public_key: (r.public_key as string | null) ?? null,
  tool_check: obj(r.tool_check),
  problem: (r.problem as string | null) ?? null,
  signed_at: iso(r.signed_at),
  released_at: iso(r.released_at),
  collected_at: iso(r.collected_at),
  collected_reason: (r.collected_reason as string | null) ?? null,
  created_at: iso(r.created_at)!,
});

export async function getRelease(db: Pick<Db, "query">, buildId: string): Promise<BuildRelease | null> {
  if (!/^[0-9a-f-]{36}$/i.test(buildId)) return null;
  const exists = (await db.query(`SELECT to_regclass('${T}.build_releases') IS NOT NULL AS yes`)).rows[0]?.yes;
  if (!exists) return null;
  const r = (await db.query(`SELECT * FROM ${T}.build_releases WHERE build_id::text = $1`, [buildId])).rows[0] as Record<string, unknown> | undefined;
  return r ? toRelease(r) : null;
}

/** Mynt's own copy of the image stage's result, taken when the stage ended. */
export async function recordImages(db: Db, o: { build_id: string; app_id: string | null; source_sha256: string; report: ImagesReport | null }): Promise<void> {
  await db.query(
    `INSERT INTO ${T}.build_releases (build_id, app_id, source_sha256, images_report, compose) VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (build_id) DO UPDATE SET source_sha256 = EXCLUDED.source_sha256, images_report = EXCLUDED.images_report, compose = EXCLUDED.compose,
       images = '[]', stored = false, manifest = NULL, manifest_signature = NULL, provenance = NULL, summary = NULL, signed_at = NULL, released_at = NULL, problem = NULL, tool_check = NULL`,
    [o.build_id, o.app_id, o.source_sha256, o.report ? JSON.stringify(o.report) : null, o.report?.compose ? JSON.stringify(o.report.compose) : null],
  );
}

export async function releaseProblem(db: Db, buildId: string, problem: string): Promise<void> {
  await db.query(`UPDATE ${T}.build_releases SET problem = $2 WHERE build_id = $1`, [buildId, problem.slice(0, 1000)]);
}

// ---- storing: sandbox → Mynt's server (hashing) → the image store ----

const SHA = /^[0-9a-f]{64}$/;
const str = (v: unknown) => (typeof v === "string" ? v : "");

/** Streams one file out of a sandbox into the store under `key`, and returns the sha256 Mynt took of it on the way. */
async function streamIn(store: ImageStore, url: string, key: string, size: number, contentType: string, fetchImpl: typeof fetch): Promise<string> {
  const res = await fetchImpl(url, { signal: AbortSignal.timeout(30 * 60_000) });
  if (!res.ok || !res.body) throw new Error(`the verification sandbox didn't serve the file (${res.status})`);
  const hash = createHash("sha256");
  let seen = 0;
  const hashing = new Transform({
    transform(chunk: Buffer, _enc, done) {
      hash.update(chunk);
      seen += chunk.length;
      // Never more than the size the store was promised.
      done(seen > size ? new Error("the file grew while it was being stored") : null, chunk);
    },
  });
  const source = Readable.fromWeb(res.body as Parameters<typeof Readable.fromWeb>[0]);
  const stored = store.put(key, hashing, size, contentType);
  await Promise.all([pipeline(source, hashing), stored]);
  if (seen !== size) throw new Error(`the file was ${seen} bytes, not the ${size} the image stage reported`);
  return hash.digest("hex");
}

/**
 * Stores every archive (and SBOM) the image stage exported. Returns the images as stored. Throws, naming the image,
 * when one can't be stored or isn't the bytes the image stage reported; what was stored for this build is then removed.
 */
export async function storeRelease(
  db: Db,
  store: ImageStore,
  sandboxes: SandboxHost,
  o: { build_id: string; sandbox_id: string; report: ImagesReport; max_bytes: number; fetch?: typeof fetch },
): Promise<ReleaseImage[]> {
  const fetchImpl = o.fetch ?? fetch;
  const out: ReleaseImage[] = [];
  const put: string[] = [];
  try {
    for (const row of o.report.images ?? []) {
      const service = str(row.service);
      const name = str(row.name) || service;
      const a = row.archive as { file?: string; path?: string; sha256?: string; size?: number } | undefined;
      if (!a || !SHA.test(str(a.sha256)) || !a.path || !Number.isInteger(a.size) || !a.file) throw new Error(`${service}: the image stage exported no archive`);
      if (a.size! > o.max_bytes) throw new Error(`${service}: its archive is ${Math.round(a.size! / 1048576)} MB, over the ${Math.round(o.max_bytes / 1048576)} MB Mynt keeps for one image`);
      const key = imageKey(a.sha256!);
      // The same archive, already stored under its own digest by an earlier build: nothing to send.
      const there = await store.head(key);
      if (!there || there.size !== a.size) {
        const got = await streamIn(store, await sandboxes.downloadUrl(o.sandbox_id, a.path, 3600), key, a.size!, "application/gzip", fetchImpl);
        put.push(key);
        if (got !== a.sha256) throw new Error(`${service}: the archive Mynt stored hashes to ${got.slice(0, 12)}…, not the ${a.sha256!.slice(0, 12)}… the image stage reported`);
      }
      const s = row.sbom as { path?: string; sha256?: string; components?: number } | undefined;
      let sbom: ReleaseImage["sbom"] = null;
      if (s?.path && SHA.test(str(s.sha256))) {
        const sized = await sandboxes.exec(o.sandbox_id, `[ -f '${s.path}' ] && [ ! -L '${s.path}' ] && stat -c %s '${s.path}'`, { timeoutSeconds: 30 });
        const size = Number(sized.stdout.trim());
        let skey: string | null = null;
        if (sized.exitCode === 0 && Number.isInteger(size) && size > 0) {
          skey = sbomKey(o.build_id, name);
          const got = await streamIn(store, await sandboxes.downloadUrl(o.sandbox_id, s.path, 3600), skey, size, "application/json", fetchImpl);
          put.push(skey);
          if (got !== s.sha256) throw new Error(`${service}: the SBOM Mynt stored isn't the one the image stage reported`);
        }
        sbom = { file: `${name}.cdx.json`, sha256: s.sha256!, components: Number(s.components ?? 0), key: skey };
      }
      const scan = (row.scan as Record<string, unknown> | undefined) ?? null;
      out.push({
        service,
        name,
        source: row.source === "pull" ? "pull" : "build",
        ref: str(row.ref),
        image_id: str(row.image_id),
        archive: { file: a.file!, sha256: a.sha256!, size: a.size!, key },
        dockerfile: (row.dockerfile as string | undefined) ?? null,
        base_images: (row.base_images as ReleaseImage["base_images"] | undefined) ?? [],
        sbom,
        scan,
        size_bytes: typeof row.size_bytes === "number" ? row.size_bytes : null,
      });
    }
  } catch (e) {
    // Content-addressed archives may be another build's too: only this build's own SBOMs are taken back.
    for (const key of put.filter((k) => k.startsWith(buildPrefix(o.build_id)))) await store.delete(key).catch(() => undefined);
    throw e;
  }
  const bytes = out.reduce((n, i) => n + i.archive.size, 0);
  await db.query(`UPDATE ${T}.build_releases SET images = $2, stored = true, bytes = $3, problem = NULL WHERE build_id = $1`, [o.build_id, JSON.stringify(out), bytes]);
  return out;
}

// ---- signing ----

export interface SignInput {
  build_id: string;
  app_id: string | null;
  builder_id: string;
  mynt_version: string;
  repository: string | null;
  branch: string | null;
  checks: ReleaseCheck[];
  tools: Record<string, string>;
  started_at: string;
}

/** The files a release's manifest lists: every archive and SBOM, the Compose file, the source package. */
export function manifestFiles(r: Pick<BuildRelease, "images" | "compose" | "source_sha256">): ManifestFile[] {
  return [
    ...r.images.map((i) => ({ name: i.archive.file, sha256: i.archive.sha256 })),
    ...r.images.flatMap((i) => (i.sbom ? [{ name: i.sbom.file, sha256: i.sbom.sha256 }] : [])),
    ...(r.compose ? [{ name: r.compose.file, sha256: r.compose.sha256 }] : []),
    { name: "source.tgz", sha256: r.source_sha256 },
  ];
}

/** Signs the release's manifest and provenance in the confidential host and keeps both with the build. */
export async function signRelease(db: Db, host: ConfidentialHost, o: SignInput): Promise<BuildRelease> {
  const r = await getRelease(db, o.build_id);
  if (!r) throw new Error("This build has no release to sign");
  const key = await releaseKey(host);
  const manifest = releaseManifest(manifestFiles(r));
  const signature = await signManifest(host, manifest);
  const now = new Date().toISOString();
  const provenance = await signStatement(
    host,
    provenanceStatement({
      build_id: o.build_id,
      app_id: o.app_id,
      builder_id: o.builder_id,
      mynt_version: o.mynt_version,
      source: { sha256: r.source_sha256, repository: o.repository, branch: o.branch },
      compose: r.compose ? { file: r.compose.file, sha256: r.compose.sha256 } : null,
      images: r.images,
      checks: o.checks,
      tools: o.tools,
      policy: BUILD_POLICY_REF,
      started_at: o.started_at,
      finished_at: now,
    }),
  );
  await db.query(`UPDATE ${T}.build_releases SET manifest = $2, manifest_signature = $3, provenance = $4, key_id = $5, public_key = $6, signed_at = $7, summary = NULL, released_at = NULL WHERE build_id = $1`, [
    o.build_id,
    manifest,
    JSON.stringify(signature),
    JSON.stringify(provenance),
    key.key_id,
    key.public_key,
    now,
  ]);
  return (await getRelease(db, o.build_id))!;
}

export async function recordToolCheck(db: Db, buildId: string, check: BuildRelease["tool_check"]): Promise<void> {
  await db.query(`UPDATE ${T}.build_releases SET tool_check = $2 WHERE build_id = $1`, [buildId, check ? JSON.stringify(check) : null]);
}

/** The build ended verified: Mynt signs its verification summary, and the release can be hosted. */
export async function finaliseRelease(db: Db, host: ConfidentialHost, o: { build_id: string; builder_id: string; mynt_version: string; audit: string }): Promise<BuildRelease | null> {
  const r = await getRelease(db, o.build_id);
  if (!r?.provenance || !r.manifest) return null;
  const key = await releaseKey(host);
  const statement = openEnvelope<{ subject: { name: string; digest: { sha256: string } }[] }>(key, r.provenance);
  if (!statement) throw new Error("The release's provenance no longer verifies with Mynt's release key");
  const now = new Date().toISOString();
  const summary = await signStatement(
    host,
    verificationSummary({ build_id: o.build_id, verifier_id: o.builder_id, mynt_version: o.mynt_version, subjects: statement.subject, provenance_sha256: envelopePayloadSha256(r.provenance), policy: BUILD_POLICY_REF, audit: o.audit, verified_at: now }),
  );
  await db.query(`UPDATE ${T}.build_releases SET summary = $2, released_at = $3 WHERE build_id = $1`, [o.build_id, JSON.stringify(summary), now]);
  return getRelease(db, o.build_id);
}

// ---- checking a stored release ----

export interface ReleaseVerdict {
  ok: boolean;
  problems: string[];
  key_id: string | null;
}

/**
 * Whether a stored release is what Mynt signed: the manifest's signature, the provenance and the summary verify with
 * `key`, the manifest lists exactly the stored files, and the provenance's subjects are exactly the stored images.
 * `released`: also require the verification summary (the build passed).
 */
export function verifyRelease(r: BuildRelease, key: ReleaseKey, o: { released?: boolean } = {}): ReleaseVerdict {
  const problems: string[] = [];
  if (r.collected_at) problems.push(`its images were removed from Mynt's image store on ${r.collected_at.slice(0, 10)}${r.collected_reason ? ` (${r.collected_reason})` : ""}`);
  if (!r.manifest || !r.manifest_signature || !r.provenance) return { ok: false, problems: [...problems, "Mynt never signed it"], key_id: r.key_id };
  if (r.key_id !== key.key_id) problems.push("it was signed with a key that isn't Mynt's release key now");
  else if (!verifyBlob(key, r.manifest, r.manifest_signature)) problems.push("the signature on its manifest doesn't verify");
  try {
    const want = releaseManifest(manifestFiles(r));
    if (want !== r.manifest) problems.push("its manifest doesn't list the files on record");
    parseManifest(r.manifest);
  } catch (e) {
    problems.push((e as Error).message);
  }
  const statement = openEnvelope<{ predicateType?: string; subject?: { name: string; digest: { sha256: string } }[] }>(key, r.provenance);
  if (!statement) problems.push("the signature on its provenance doesn't verify");
  else {
    if (statement.predicateType !== SLSA_PROVENANCE_TYPE) problems.push("its provenance isn't a SLSA provenance statement");
    const subjects = new Set((statement.subject ?? []).map((s) => `${s.name}=${s.digest?.sha256}`));
    for (const i of r.images) {
      if (!subjects.has(`${i.archive.file}=${i.archive.sha256}`)) problems.push(`its provenance doesn't name ${i.service}'s archive`);
      if (!subjects.has(`image:${i.service}=${i.image_id.replace(/^sha256:/, "")}`)) problems.push(`its provenance doesn't name ${i.service}'s image digest`);
    }
  }
  if (o.released) {
    const vsa = openEnvelope<{ predicate?: { verificationResult?: string; inputAttestations?: { digest?: { sha256?: string } }[] } }>(key, r.summary);
    if (!vsa) problems.push("it has no verification summary signed by Mynt (the build didn't end verified)");
    else if (vsa.predicate?.verificationResult !== "PASSED" || vsa.predicate.inputAttestations?.[0]?.digest?.sha256 !== envelopePayloadSha256(r.provenance)) problems.push("its verification summary isn't about this provenance");
  }
  return { ok: problems.length === 0, problems, key_id: r.key_id };
}

export const storedKey = (r: BuildRelease): ReleaseKey | null => (r.public_key ? releaseKeyFromRaw(r.public_key) : null);

// ---- what people see ----

const SHORT = 12;
export const shortDigest = (d: string | null | undefined) => (d ? d.replace(/^sha256:/, "").slice(0, SHORT) : null);

/** One row per image, as a build's page and an app's Security & risk tab show it. */
export function releaseImagesView(r: BuildRelease, verdict: ReleaseVerdict | null) {
  // Before anything was stored, the image stage's own rows: built and scanned, not kept.
  const rows: ReleaseImage[] = r.images.length
    ? r.images
    : (r.images_report?.images ?? []).map((row) => ({
        service: str(row.service) || str(row.ref),
        name: str(row.name) || str(row.service),
        source: row.source === "pull" ? ("pull" as const) : ("build" as const),
        ref: str(row.ref),
        image_id: str(row.image_id),
        archive: { file: "", sha256: "", size: 0, key: "" },
        base_images: (row.base_images as ReleaseImage["base_images"] | undefined) ?? [],
        sbom: row.sbom ? { file: "", sha256: str((row.sbom as { sha256?: string }).sha256), components: Number((row.sbom as { components?: number }).components ?? 0), key: null } : null,
        scan: (row.scan as Record<string, unknown> | undefined) ?? null,
        size_bytes: typeof row.size_bytes === "number" ? row.size_bytes : null,
      }));
  return rows.map((i) => {
    const scan = i.scan as { critical?: number; high?: number; medium?: number; low?: number; blocking?: string[]; unfixable?: string[]; publisher_built?: string[]; tool?: string; tool_version?: string } | null;
    return {
      service: i.service,
      source: i.source,
      // The image's own digest (what the container engine calls its id), and the digest of the archive that is stored.
      image_digest: i.image_id || null,
      archive_sha256: i.archive.sha256 || null,
      archive_bytes: i.archive.size || null, // null: not stored, so not measured
      image_bytes: i.size_bytes,
      stored: !!i.archive.key && !r.collected_at,
      signed: !!i.archive.sha256 && !!verdict?.ok,
      base_images: i.base_images,
      scan: scan
        ? {
            critical: scan.critical ?? null,
            high: scan.high ?? null,
            medium: scan.medium ?? null,
            low: scan.low ?? null,
            fails_the_build: scan.blocking?.length ?? null,
            no_fix_available: scan.unfixable?.length ?? null,
            publisher_compiled: scan.publisher_built?.length ?? null,
            tool: [scan.tool, scan.tool_version].filter(Boolean).join(" ") || null,
          }
        : null,
      sbom: i.sbom ? { format: "CycloneDX", components: i.sbom.components, sha256: i.sbom.sha256, kept: !!i.sbom.key && !r.collected_at } : null,
    };
  });
}

/** A build's release as its developer sees it: no store keys, no links. */
export function releaseView(r: BuildRelease, key: ReleaseKey | null) {
  const verdict = key && r.manifest ? verifyRelease(r, key, { released: !!r.released_at }) : null;
  return {
    build_id: r.build_id,
    source_sha256: r.source_sha256,
    built_once: r.stored,
    // "released": signed, and the build ended verified. "signed": signed while the build was still being decided
    // (or it didn't pass). "stored": kept, not signed. "not_kept": this Mynt kept no images for the build.
    state: r.collected_at ? "removed" : r.released_at ? "released" : r.signed_at ? "signed" : r.stored ? "stored" : "not_kept",
    signed: !!verdict?.ok,
    signature_problems: verdict && !verdict.ok ? verdict.problems : [],
    key_id: r.key_id,
    signed_at: r.signed_at,
    released_at: r.released_at,
    removed_at: r.collected_at,
    removed_reason: r.collected_reason,
    provenance: r.provenance ? { format: "in-toto Statement v1, SLSA provenance v1, DSSE envelope", slsa_build_level: SLSA_BUILD_LEVEL, sha256: envelopePayloadSha256(r.provenance) } : null,
    verification_summary: r.summary ? { format: "SLSA verification summary v1, DSSE envelope", sha256: envelopePayloadSha256(r.summary) } : null,
    checked_with: r.tool_check,
    problem: r.problem,
    images: releaseImagesView(r, verdict),
    total_archive_bytes: r.bytes,
  };
}

// ---- retention ----

export interface CollectResult {
  releases_collected: string[];
  objects_deleted: number;
  bytes_freed: number;
  kept: number;
  failed: number;
}

/**
 * Removes from the image store what nothing can run any more. Kept: the images of every build that is online (or
 * going online beside one), of the build that was online before it for each app (so rollback_deploy has something to
 * roll back to), of each app's newest verified build, of every verified build younger than `keepDays`, and of
 * every build still being verified. Everything else goes: the archives no kept release shares, each collected
 * build's SBOMs, and archives no release names at all (once a day old, so an upload in progress is never removed).
 * The build's record, its signatures and its provenance stay; only the bytes go, and the record says when and why.
 */
export async function collectImages(db: Db, store: ImageStore, o: { keepDays: number; now?: Date }): Promise<CollectResult> {
  const now = o.now ?? new Date();
  const have = async (table: string) => !!(await db.query(`SELECT to_regclass('${T}.${table}') IS NOT NULL AS yes`)).rows[0]?.yes;
  const keep = new Set<string>();
  const add = (rows: Record<string, unknown>[]) => rows.forEach((r) => r.build_id && keep.add(String(r.build_id)));
  if (await have("hosted_apps")) add((await db.query(`SELECT build_id::text AS build_id FROM ${T}.hosted_apps`)).rows);
  if (await have("hosted_candidates")) add((await db.query(`SELECT build_id::text AS build_id FROM ${T}.hosted_candidates WHERE status IN ('deploying', 'running')`)).rows);
  if (await have("hosted_releases"))
    add(
      (
        await db.query(
          `SELECT DISTINCT ON (d.app_id) d.build_id::text AS build_id FROM ${T}.hosted_releases d JOIN ${T}.hosted_apps h ON h.app_id = d.app_id
           WHERE d.build_id <> h.build_id AND d.went_online_at IS NOT NULL ORDER BY d.app_id, d.went_online_at DESC`,
        )
      ).rows,
    );
  add((await db.query(`SELECT DISTINCT ON (app_id) id::text AS build_id FROM ${T}.build_runs WHERE status = 'succeeded' AND app_id IS NOT NULL ORDER BY app_id, COALESCE(finished_at, updated_at) DESC`)).rows);
  add(
    (
      await db.query(
        `SELECT id::text AS build_id FROM ${T}.build_runs WHERE (status = 'succeeded' AND COALESCE(finished_at, updated_at) > $1::timestamptz - make_interval(days => $2))
           OR status NOT IN ('succeeded', 'blocked', 'failed', 'stopped', 'over_budget')`,
        [now.toISOString(), o.keepDays],
      )
    ).rows,
  );
  const all = (await db.query(`SELECT r.*, b.status AS build_status FROM ${T}.build_releases r JOIN ${T}.build_runs b ON b.id = r.build_id WHERE r.stored AND r.collected_at IS NULL`)).rows as Record<string, unknown>[];
  const keptKeys = new Set<string>();
  for (const row of all) if (keep.has(String(row.build_id))) for (const i of toRelease(row).images) keptKeys.add(i.archive.key);
  const result: CollectResult = { releases_collected: [], objects_deleted: 0, bytes_freed: 0, kept: 0, failed: 0 };
  for (const row of all) {
    const r = toRelease(row);
    if (keep.has(r.build_id)) {
      result.kept++;
      continue;
    }
    let failed = false;
    for (const i of r.images) {
      for (const [key, size] of [[i.archive.key, i.archive.size] as const, ...(i.sbom?.key ? [[i.sbom.key, 0] as const] : [])]) {
        if (keptKeys.has(key)) continue;
        try {
          await store.delete(key);
          result.objects_deleted++;
          result.bytes_freed += size;
        } catch {
          failed = true;
        }
      }
    }
    if (failed) {
      // Tried again on the next round; the record still says the images are there.
      result.failed++;
      continue;
    }
    const why = row.build_status === "succeeded" ? `not online, not the app's newest verified build, and verified more than ${o.keepDays} days before` : `its build ended ${String(row.build_status)}`;
    await db.query(`UPDATE ${T}.build_releases SET collected_at = $2, collected_reason = $3 WHERE build_id = $1`, [r.build_id, now.toISOString(), why]);
    result.releases_collected.push(r.build_id);
  }
  // Archives no release on record names (a build that was removed, an upload that was cut off).
  const named = new Set<string>();
  for (const row of (await db.query(`SELECT images FROM ${T}.build_releases WHERE collected_at IS NULL`)).rows)
    for (const i of obj<ReleaseImage[]>(row.images) ?? []) {
      named.add(i.archive.key);
      if (i.sbom?.key) named.add(i.sbom.key);
    }
  // The same for SBOMs kept under a build that is no longer on record.
  for (const o2 of [...(await store.list(IMAGE_PREFIX).catch(() => [])), ...(await store.list("builds/").catch(() => []))]) {
    if (named.has(o2.key)) continue;
    const age = o2.last_modified ? now.getTime() - Date.parse(o2.last_modified) : 0;
    if (!(age > 24 * 3600_000)) continue;
    try {
      await store.delete(o2.key);
      result.objects_deleted++;
      result.bytes_freed += o2.size;
    } catch {
      result.failed++;
    }
  }
  return result;
}

/** What the image store holds for builds on record, for ops_status: null figures when nothing is kept. */
export async function storedTotals(db: Db): Promise<{ releases: number; bytes: number | null }> {
  const exists = (await db.query(`SELECT to_regclass('${T}.build_releases') IS NOT NULL AS yes`)).rows[0]?.yes;
  if (!exists) return { releases: 0, bytes: null };
  const r = (await db.query(`SELECT count(*)::int AS n, sum(bytes) AS bytes FROM ${T}.build_releases WHERE stored AND collected_at IS NULL`)).rows[0];
  return { releases: Number(r?.n ?? 0), bytes: r?.bytes == null ? null : Number(r.bytes) };
}
