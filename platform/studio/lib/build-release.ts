// A build's release as Mynt gives it (get_build_release), and what is online for an app (hosting_status's `online`):
// the container images Mynt built once while verifying the build, each by its digest, with whether Mynt's signature
// on it verifies, its scan and its SBOM. Pure: the routes read Mynt's replies into these shapes, and the views and
// the tests share them. A figure Mynt didn't send is null and shown as "Not measured", never 0.

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

const DIGEST = /^(sha256:)?[0-9a-f]{64}$/;
const digest = (v: unknown) => {
  const s = str(v);
  return s && DIGEST.test(s) ? s : null;
};

/** The first twelve characters of a digest, as shown in a table (the whole of it is the cell's title). */
export const shortDigest = (d: string | null) => (d ? d.replace(/^sha256:/, "").slice(0, 12) : null);
export const NOT_MEASURED = "Not measured";
/** A size in megabytes, or "Not measured". */
export const sizeText = (bytes: number | null) => (bytes === null ? NOT_MEASURED : bytes >= 1048576 ? `${(bytes / 1048576).toFixed(1)} MB` : `${Math.max(1, Math.round(bytes / 1024))} KB`);

export type ImageScan = {
  critical: number | null;
  high: number | null;
  medium: number | null;
  low: number | null;
  failsTheBuild: number | null;
  noFixAvailable: number | null;
  publisherCompiled: number | null;
  tool: string | null;
};
export type ReleaseImage = {
  service: string;
  imageDigest: string | null;
  archiveSha256: string | null;
  archiveBytes: number | null;
  stored: boolean;
  signed: boolean;
  scan: ImageScan | null;
  sbom: { components: number | null; sha256: string | null; kept: boolean } | null;
};

export type ReleaseState = "released" | "signed" | "stored" | "not_kept" | "removed";
export const RELEASE_STATE_TEXT: Record<ReleaseState, string> = {
  released: "Signed and released",
  signed: "Signed, not released",
  stored: "Stored, not signed",
  not_kept: "Not kept",
  removed: "Images removed",
};
export const RELEASE_STATE_TONE: Record<ReleaseState, "green" | "amber" | "red" | "gray"> = { released: "green", signed: "amber", stored: "amber", not_kept: "gray", removed: "gray" };

export type BuildRelease = {
  available: true;
  buildId: string;
  state: ReleaseState;
  signed: boolean;
  problems: string[];
  keyId: string | null;
  signedAt: string | null;
  slsaBuildLevel: number | null;
  checkedWith: string | null;
  removedReason: string | null;
  images: ReleaseImage[];
};
export type NoRelease = { available: false; reason: string };

const scanFrom = (v: unknown): ImageScan | null =>
  isObj(v)
    ? {
        critical: num(v.critical),
        high: num(v.high),
        medium: num(v.medium),
        low: num(v.low),
        failsTheBuild: num(v.fails_the_build),
        noFixAvailable: num(v.no_fix_available),
        publisherCompiled: num(v.publisher_compiled),
        tool: str(v.tool),
      }
    : null;

/** get_build_release's reply. A build with no release says why, in Mynt's words. */
export function releaseFrom(reply: unknown): BuildRelease | NoRelease {
  if (!isObj(reply)) return { available: false, reason: "Mynt didn't answer with this build's release." };
  const buildId = str(reply.build_id);
  const state = str(reply.state) as ReleaseState | null;
  if (!buildId || !state || !(state in RELEASE_STATE_TEXT)) return { available: false, reason: str(reply.reason) ?? "Mynt kept no images for this build." };
  const provenance = isObj(reply.provenance) ? reply.provenance : null;
  const checked = isObj(reply.checked_with) ? reply.checked_with : null;
  return {
    available: true,
    buildId,
    state,
    signed: reply.signed === true,
    problems: arr(reply.signature_problems).flatMap((p) => (str(p) ? [str(p)!] : [])),
    keyId: str(reply.key_id),
    signedAt: str(reply.signed_at),
    slsaBuildLevel: provenance ? num(provenance.slsa_build_level) : null,
    checkedWith: checked && checked.ok === true ? [str(checked.tool), str(checked.tool_version)].filter(Boolean).join(" ") || null : null,
    removedReason: str(reply.removed_reason),
    images: arr(reply.images)
      .filter(isObj)
      .flatMap((i): ReleaseImage[] => {
        const service = str(i.service);
        if (!service) return [];
        const sbom = isObj(i.sbom) ? i.sbom : null;
        return [
          {
            service,
            imageDigest: digest(i.image_digest),
            archiveSha256: digest(i.archive_sha256),
            archiveBytes: num(i.archive_bytes),
            stored: i.stored === true,
            signed: i.signed === true,
            scan: scanFrom(i.scan),
            sbom: sbom ? { components: num(sbom.components), sha256: digest(sbom.sha256), kept: sbom.kept === true } : null,
          },
        ];
      }),
  };
}

/** A scan in a few words: the counts that matter, and how many are waived by a written exception. */
export function scanText(s: ImageScan | null): string {
  if (!s || s.critical === null || s.high === null) return "Not scanned";
  const waived = (s.noFixAvailable ?? 0) + (s.publisherCompiled ?? 0);
  const base = `${s.critical} critical, ${s.high} high`;
  if (s.failsTheBuild) return `${base} (${s.failsTheBuild} the build must fix)`;
  return waived ? `${base} (${waived} with no fix the build can make)` : base;
}
export const scanTone = (s: ImageScan | null): "green" | "amber" | "red" | "gray" => (!s || s.critical === null || s.high === null ? "gray" : s.failsTheBuild ? "red" : s.critical + s.high > 0 ? "amber" : "green");

/** An SBOM in a few words. */
export const sbomText = (s: ReleaseImage["sbom"]) => (!s ? "None" : `CycloneDX, ${s.components === null ? "components not measured" : `${s.components} components`}${s.kept ? "" : " (not kept)"}`);

// ---- what is online (hosting_status's `online`) ----

export type OnlineImage = {
  service: string;
  imageDigest: string | null;
  archiveSha256: string | null;
  archiveBytes: number | null;
  /** The image id the app's machine reported after loading the archive it had verified; null until it has. */
  loadedImageId: string | null;
};
export type OnlineRelease = {
  /** image_store: run from the images Mynt verified, by digest. built_on_machine: built there from the commit. */
  from: "image_store" | "built_on_machine";
  buildId: string | null;
  /** When the machine checked Mynt's signature on the release manifest; null while it deploys, or when it built. */
  signatureVerifiedAt: string | null;
  images: OnlineImage[];
};

export function onlineFrom(v: unknown): OnlineRelease | null {
  if (!isObj(v)) return null;
  const from = v.from === "image_store" ? "image_store" : v.from === "built_on_machine" ? "built_on_machine" : null;
  if (!from) return null;
  return {
    from,
    buildId: str(v.build_id),
    signatureVerifiedAt: str(v.signature_verified_on_machine_at),
    images: arr(v.images)
      .filter(isObj)
      .flatMap((i): OnlineImage[] => {
        const service = str(i.service);
        return service ? [{ service, imageDigest: digest(i.image_digest), archiveSha256: digest(i.archive_sha256), archiveBytes: num(i.archive_bytes), loadedImageId: digest(i.loaded_image_id) }] : [];
      }),
  };
}

/** One line saying where what is online came from. */
export function onlineSourceText(o: OnlineRelease): string {
  if (o.from === "built_on_machine") return "Built on the app's machine from the verified commit. Its images weren't run from Mynt's image store, so there are no digests to compare.";
  if (!o.signatureVerifiedAt) return "From Mynt's image store. The app's machine hasn't reported checking Mynt's signature yet.";
  return `From Mynt's image store. The app's machine checked Mynt's signature and each image's digest on ${o.signatureVerifiedAt.slice(0, 10)} before starting them.`;
}
