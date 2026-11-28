// What Mynt signs when it releases a verified build, and how anyone checks it.
//
// Three small documents per build, all in standard formats, all signed with one Ed25519 key that exists only inside
// the confidential host (RELEASE_SIGNING_KEY; the host's policy lets Mynt's server ask for a signature and read the
// public half, nothing else):
//
//   the manifest     sha256sum's own format ("<sha256>  <file>" per line): each image archive, each image's SBOM,
//                    the compose file and the source package. Its signature is the raw Ed25519 signature over the
//                    manifest's bytes, so `cosign verify-blob --key` and `openssl pkeyutl -verify -rawin` both
//                    check it, and `sha256sum -c` checks the files against it. This is what an app's machine
//                    verifies before it starts anything (hosting.ts).
//   the provenance   an in-toto Statement v1 with a SLSA provenance v1 predicate, in a DSSE envelope: what was built
//                    (the archives and the images' own digests), from what (the verified source and each base image),
//                    by which builder, with which tools, and what each check found.
//                    `cosign verify-blob-attestation --type slsaprovenance1` checks it.
//   the summary      a SLSA verification summary (VSA), signed only when the build passed everything, the audit
//                    included: Mynt's statement that this release met its policy.
//
// The signing key signs whatever Mynt's server hands it, so a signature means "Mynt's server released this", exactly
// as a CI system's signing identity does. Nothing from a sandbox is signed as it arrived: the digests are the ones
// Mynt's server took as it stored each archive (build-releases.ts).
import { createHash, createPublicKey, verify as edVerify } from "node:crypto";
import { readFileSync } from "node:fs";
import { RELEASE_SIGNING_KEY, type ConfidentialHost } from "./confidential/host.js";
import { BUILD_POLICY, type BuildPolicyRef } from "./build-policy.js";

export const INTOTO_STATEMENT_TYPE = "https://in-toto.io/Statement/v1";
export const SLSA_PROVENANCE_TYPE = "https://slsa.dev/provenance/v1";
export const SLSA_VSA_TYPE = "https://slsa.dev/verification_summary/v1";
export const DSSE_PAYLOAD_TYPE = "application/vnd.in-toto+json";
export const BUILD_TYPE = "urn:mynt:build-verification:v1";
// The SLSA Build level Mynt claims for these releases, and what the next one still needs (the policy file's own words).
export const SLSA_BUILD_LEVEL = BUILD_POLICY.release.slsa_build_level;
export const SLSA_BUILD_LEVEL_3_MISSING = BUILD_POLICY.release.slsa_build_level_3_missing;
export const RELEASE_KEY_PATH = "/.well-known/mynt-release-key.pem";
export const RELEASE_KEY_JSON_PATH = "/.well-known/mynt-release-key.json";

// This server's version, as the provenance names its builder.
export const MYNT_VERSION: string = (() => {
  try {
    return String(JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version ?? "unknown");
  } catch {
    return "unknown";
  }
})();

const sha256Hex = (v: string | Uint8Array) => createHash("sha256").update(v).digest("hex");
const SPKI_ED25519 = Buffer.from("302a300506032b6570032100", "hex");

// ---- the public key ----

export interface ReleaseKey {
  key_id: string; // sha256 of the key's SubjectPublicKeyInfo (DER), hex: what each signature names
  algorithm: "ed25519";
  public_key: string; // raw, base64url (as the confidential host gives it)
  pem: string; // SubjectPublicKeyInfo, for cosign and openssl
}

export function releaseKeyFromRaw(raw: string): ReleaseKey {
  const bytes = Buffer.from(raw, "base64url");
  if (bytes.length !== 32) throw new Error("Not an Ed25519 public key");
  const der = Buffer.concat([SPKI_ED25519, bytes]);
  const pem = `-----BEGIN PUBLIC KEY-----\n${der.toString("base64")}\n-----END PUBLIC KEY-----\n`;
  return { key_id: sha256Hex(der), algorithm: "ed25519", public_key: raw, pem };
}

export async function releaseKey(host: ConfidentialHost): Promise<ReleaseKey> {
  return releaseKeyFromRaw(await host.publicKey(RELEASE_SIGNING_KEY));
}

// The server's confidential host, for the readers that check a release where they are (the production checks):
// installed once at start-up (index.ts), like the platform key vault. The key always comes from the host, never from
// a build's own record, so a record can't vouch for itself.
let installed: ConfidentialHost | null = null;
export const installReleaseSigner = (host: ConfidentialHost | null) => void (installed = host);
export const currentReleaseKey = async (): Promise<ReleaseKey | null> => (installed ? releaseKey(installed) : null);

// What /.well-known/mynt-release-key.json serves: the key, what it signs, where it lives and how to check a release.
export async function publishedReleaseKey(host: ConfidentialHost) {
  const k = await releaseKey(host);
  const m = await host.measurements();
  return {
    kind: "mynt.release-key",
    keys: [{ key_id: k.key_id, algorithm: k.algorithm, public_key: k.public_key, pem: k.pem, use: "Signs each verified build's release manifest, its SLSA provenance and its verification summary" }],
    held_by: m.attested ? `Mynt's confidential service (${m.host}), in attested hardware` : "Mynt's own server process (the local confidential host): nothing about where this key lives is attested",
    slsa_build_level: SLSA_BUILD_LEVEL,
    verify: {
      manifest: "cosign verify-blob --key mynt-release-key.pem --signature SHA256SUMS.sig --insecure-ignore-tlog=true SHA256SUMS && sha256sum -c SHA256SUMS",
      provenance: "cosign verify-blob-attestation --key mynt-release-key.pem --signature provenance.dsse.json --type slsaprovenance1 --insecure-ignore-tlog=true <image archive>",
      note: "Signatures are not in a public transparency log, which is why the commands turn that check off.",
    },
  };
}

// ---- the manifest ----

export interface ManifestFile {
  name: string; // a plain file name: [a-z0-9][a-z0-9._-]*
  sha256: string;
}
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,120}$/;

/** The manifest's text: one "<sha256>  <name>" line per file, sorted by name, each ending in a newline. */
export function releaseManifest(files: ManifestFile[]): string {
  const seen = new Set<string>();
  for (const f of files) {
    if (!FILE_NAME.test(f.name)) throw new Error(`Not a release file name: ${f.name.slice(0, 80)}`);
    if (!/^[0-9a-f]{64}$/.test(f.sha256)) throw new Error(`${f.name} has no sha256`);
    if (seen.has(f.name)) throw new Error(`Two release files are named ${f.name}`);
    seen.add(f.name);
  }
  return [...files].sort((a, b) => (a.name < b.name ? -1 : 1)).map((f) => `${f.sha256}  ${f.name}\n`).join("");
}

export function parseManifest(text: string): ManifestFile[] {
  return text
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const m = line.match(/^([0-9a-f]{64}) {2}(\S+)$/);
      if (!m) throw new Error("The release manifest has a line that isn't '<sha256>  <file>'");
      return { sha256: m[1], name: m[2] };
    });
}

// ---- signatures ----

export interface BlobSignature {
  key_id: string;
  signature: string; // base64 (what cosign's --signature takes)
}
export interface DsseEnvelope {
  payloadType: string;
  payload: string; // base64
  signatures: { keyid: string; sig: string }[];
}

async function sign(host: ConfidentialHost, message: Uint8Array): Promise<BlobSignature> {
  const s = await host.sign({ name: RELEASE_SIGNING_KEY }, message);
  return { key_id: releaseKeyFromRaw(s.public_key).key_id, signature: Buffer.from(s.signature, "hex").toString("base64") };
}

export const signManifest = (host: ConfidentialHost, manifest: string) => sign(host, Buffer.from(manifest, "utf8"));

// DSSE's pre-authentication encoding: what is actually signed.
export const dssePae = (payloadType: string, payload: Uint8Array) =>
  Buffer.concat([Buffer.from(`DSSEv1 ${Buffer.byteLength(payloadType)} ${payloadType} ${payload.length} `, "utf8"), Buffer.from(payload)]);

export async function signStatement(host: ConfidentialHost, statement: unknown): Promise<DsseEnvelope> {
  const payload = Buffer.from(JSON.stringify(statement), "utf8");
  const s = await sign(host, dssePae(DSSE_PAYLOAD_TYPE, payload));
  // keyid is left empty, as cosign leaves it for a key it was handed: a verifier that knows the key by another name
  // would otherwise skip the signature. Which key signed is on Mynt's record beside the envelope (key_id).
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payload.toString("base64"), signatures: [{ keyid: "", sig: s.signature }] };
}

const keyObject = (key: ReleaseKey) => createPublicKey({ key: Buffer.concat([SPKI_ED25519, Buffer.from(key.public_key, "base64url")]), format: "der", type: "spki" });

export function verifyBlob(key: ReleaseKey, message: string | Uint8Array, sig: BlobSignature | null | undefined): boolean {
  if (!sig || sig.key_id !== key.key_id) return false;
  try {
    return edVerify(null, typeof message === "string" ? Buffer.from(message, "utf8") : message, keyObject(key), Buffer.from(sig.signature, "base64"));
  } catch {
    return false;
  }
}

/** The statement inside an envelope, if a signature by `key` over it verifies; null otherwise. */
export function openEnvelope<T = Record<string, unknown>>(key: ReleaseKey, envelope: DsseEnvelope | null | undefined): T | null {
  if (!envelope || envelope.payloadType !== DSSE_PAYLOAD_TYPE || typeof envelope.payload !== "string") return null;
  const payload = Buffer.from(envelope.payload, "base64");
  const ok = (envelope.signatures ?? []).some((s) => (!s.keyid || s.keyid === key.key_id) && verifyBlob(key, dssePae(envelope.payloadType, payload), { key_id: key.key_id, signature: s.sig }));
  if (!ok) return null;
  try {
    return JSON.parse(payload.toString("utf8")) as T;
  } catch {
    return null;
  }
}

// ---- the statements ----

export interface ReleaseImage {
  service: string;
  name: string; // the file-safe name its archive and SBOM are stored under
  source: "build" | "pull";
  ref: string; // the reference inside the archive
  image_id: string; // sha256:… the image's own content digest (its config's), as the engine that built it reports it
  archive: { file: string; sha256: string; size: number; key: string };
  dockerfile?: string | null;
  base_images: { ref: string; pinned: boolean; final?: boolean }[];
  sbom: { file: string; sha256: string; components: number; key: string | null } | null;
  scan: Record<string, unknown> | null;
  size_bytes: number | null;
}
export interface ReleaseCheck {
  name: string;
  status: "pass" | "fail" | "warn";
  detail?: string;
  tool?: string | null;
  tool_version?: string | null;
}

const digestOfRef = (ref: string) => ref.match(/@sha256:([0-9a-f]{64})$/)?.[1] ?? null;
const hexOf = (id: string) => id.replace(/^sha256:/, "");

export interface ProvenanceInput {
  build_id: string;
  app_id: string | null;
  builder_id: string; // this Mynt's public address (or urn:mynt when it has none)
  mynt_version: string;
  source: { sha256: string; repository: string | null; branch: string | null };
  compose: { file: string; sha256: string } | null;
  images: ReleaseImage[];
  checks: ReleaseCheck[];
  tools: Record<string, string>;
  policy: BuildPolicyRef;
  started_at: string;
  finished_at: string;
}

// The SLSA provenance of a build. Subjects: each image archive (the file that is stored and fetched) and each
// image's own digest. What it was built from: the verified source package and every base image a Dockerfile names
// (with its digest when the Dockerfile pins one; an unpinned base is listed without a digest, never guessed).
export function provenanceStatement(o: ProvenanceInput) {
  const checks = Buffer.from(JSON.stringify({ policy: o.policy, checks: o.checks, images: o.images.map((i) => ({ service: i.service, scan: i.scan })) }), "utf8");
  const bases = new Map<string, { ref: string; pinned: boolean }>();
  for (const i of o.images) for (const b of i.base_images) bases.set(b.ref, b);
  return {
    _type: INTOTO_STATEMENT_TYPE,
    subject: [
      ...o.images.map((i) => ({ name: i.archive.file, digest: { sha256: i.archive.sha256 } })),
      ...o.images.map((i) => ({ name: `image:${i.service}`, digest: { sha256: hexOf(i.image_id) } })),
      // A build that ships no image is still a release of its source.
      ...(o.images.length ? [] : [{ name: "source.tgz", digest: { sha256: o.source.sha256 } }]),
    ],
    predicateType: SLSA_PROVENANCE_TYPE,
    predicate: {
      buildDefinition: {
        buildType: BUILD_TYPE,
        externalParameters: {
          source: { sha256: o.source.sha256, repository: o.source.repository, branch: o.source.branch },
          compose_file: o.compose?.file ?? null,
          images: o.images.map((i) => ({ service: i.service, from: i.source, dockerfile: i.dockerfile ?? null, reference: i.source === "pull" ? i.ref : null })),
        },
        internalParameters: { tools: o.tools, policy: o.policy, slsa_build_level: SLSA_BUILD_LEVEL },
        resolvedDependencies: [
          { name: "source.tgz", digest: { sha256: o.source.sha256 }, annotations: { what: "the source package Mynt hashed when the coding agent finished, and verified" } },
          ...(o.compose ? [{ name: o.compose.file, digest: { sha256: o.compose.sha256 } }] : []),
          ...[...bases.values()].map((b) => {
            const d = digestOfRef(b.ref);
            return { uri: `docker://${b.ref}`, ...(d ? { digest: { sha256: d } } : {}), annotations: { pinned_by_digest: b.pinned } };
          }),
        ],
      },
      runDetails: {
        builder: { id: o.builder_id, version: { mynt: o.mynt_version } },
        metadata: { invocationId: o.build_id, startedOn: o.started_at, finishedOn: o.finished_at },
        byproducts: [
          ...o.images.flatMap((i) => (i.sbom ? [{ name: i.sbom.file, digest: { sha256: i.sbom.sha256 }, mediaType: "application/vnd.cyclonedx+json" }] : [])),
          // Every check Mynt ran before it signed, with its tool, version and result, and each image's scan.
          { name: "mynt-checks.json", mediaType: "application/json", digest: { sha256: sha256Hex(checks) }, content: checks.toString("base64") },
        ],
      },
    },
  };
}

// Mynt's statement that a release passed: signed only when the build ended verified (every check, and the
// independent audit when one is required).
export function verificationSummary(o: { build_id: string; verifier_id: string; mynt_version: string; subjects: { name: string; digest: { sha256: string } }[]; provenance_sha256: string; policy: BuildPolicyRef; audit: string; verified_at: string }) {
  return {
    _type: INTOTO_STATEMENT_TYPE,
    subject: o.subjects,
    predicateType: SLSA_VSA_TYPE,
    predicate: {
      verifier: { id: o.verifier_id, version: { mynt: o.mynt_version } },
      timeVerified: o.verified_at,
      resourceUri: `urn:mynt:build:${o.build_id}`,
      policy: { uri: `urn:mynt:policy:${o.policy.name}:${o.policy.version}`, digest: { sha256: o.policy.sha256 } },
      inputAttestations: [{ uri: `urn:mynt:build:${o.build_id}:provenance`, digest: { sha256: o.provenance_sha256 } }],
      verificationResult: "PASSED",
      verifiedLevels: [`SLSA_BUILD_LEVEL_${SLSA_BUILD_LEVEL}`],
      mynt_audit: o.audit,
    },
  };
}

export const envelopePayloadSha256 = (e: DsseEnvelope) => sha256Hex(Buffer.from(e.payload, "base64"));
