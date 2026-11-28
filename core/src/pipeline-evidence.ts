// Mynt's own record of the pipeline a build's source went through before the audit, for the auditor to read.
//
// An app Mynt builds has no CI of its own to show an auditor: its pipeline is Mynt's verification, which runs in a
// clean sandbox the coding agent never touched (verify-script.ts). So the audit used to see a repository with no
// dependency gate, no image scan and no image SBOM, although Mynt runs all three. This record states what Mynt ran:
// each check with its tool, version, command, bar, result and time, and each container image Mynt built from the
// verified source with its scan counts and SBOM. Mynt writes it from its own files in the verification sandbox
// (report.json, pipeline.jsonl, images.json) into the auditor's job folder; nothing in it comes from the coding
// agent, and it states facts only. How the auditor is told to read it is in workspaces/build-audit/CLAUDE.md.
//
// On a Mynt that keeps images (build once), the record also gives the release: each image's digest and the sha256 of
// its stored archive, the manifest Mynt signed and its signature, the signed SLSA provenance, the public key, what
// cosign said about both, and how the images reach an app's machine. The images' rows then come from the copy Mynt
// took when the image stage ended, not from the file in the sandbox. And every gate cites Mynt's written policy
// (schemas/build-verification-policy.json): the rule it was held to, and each written exception, in the policy's words.
import { workspaceCwd } from "./agent-host.js";
import { BUILD_POLICY, BUILD_POLICY_REF, policyGate } from "./build-policy.js";
import type { BuildRelease, ReleaseVerdict } from "./build-releases.js";
import { envelopePayloadSha256, SLSA_BUILD_LEVEL, SLSA_BUILD_LEVEL_3_MISSING, SLSA_PROVENANCE_TYPE } from "./release.js";
import type { SandboxHost } from "./sandbox-host.js";
import { VERIFY_AUDIT_SRC, VERIFY_DIR, VERIFY_RELEASE_DIR } from "./verify-script.js";

export const PIPELINE_EVIDENCE_PATH = "job/pipeline-evidence.json";

type Status = "pass" | "fail" | "warn";
interface CheckRow {
  name: string;
  status: Status;
  detail?: string;
}
interface RunRow {
  check: string;
  tool: string;
  tool_version: string;
  command: string;
  threshold: string;
  started_at: string;
  finished_at: string;
}
interface ImagesReport {
  applicable?: boolean;
  built?: boolean;
  compose_file?: string | null;
  coverage?: string;
  images?: Record<string, unknown>[];
  skipped?: { service: string; reason: string }[];
  problems?: string[];
}

// What kind of gate each check is, in the words an auditor of pipelines uses.
const GATES: Record<string, string> = {
  source: "source integrity",
  tests: "tests",
  lint_typecheck: "lint and types",
  secrets_scan: "secrets scan",
  secrets_history: "secrets scan of the history",
  dependency_audit: "dependency vulnerabilities (SCA)",
  static_scan: "static analysis (SAST)",
  sbom: "SBOM, source and images",
  image_scan: "container image vulnerability scan",
  solana_build: "verifiable program build",
  solana_tests: "program tests",
  disclosures: "required disclosures",
  release: "signed release and provenance",
};

// A build's release, with what Mynt's own verification of it said and where its key is published and held.
export interface PipelineRelease {
  release: BuildRelease;
  verdict: ReleaseVerdict | null;
  public_key_url: string | null;
  key_held_by: string;
}

const LEGACY_DEPLOYMENT =
  "This Mynt has no image store, so it keeps no images. Mynt's hosting builds these images again on the app's own machine, from the verified commit of this same source, with docker compose. The images scanned here are builds of the same source and Dockerfiles in the verification sandbox; they are not the deployed bytes, are not stored and are not signed.";
const RELEASE_DEPLOYMENT =
  "Built once. Mynt's hosting never builds: for each image it mints a link to that one archive in Mynt's image store, valid for minutes, and the app's machine fetches the archive, checks Mynt's signature on the release manifest with Mynt's public key, checks the archive's sha256 against the signed manifest, and only then loads and starts it. A signature or a digest that doesn't match stops the deploy, and whatever was running keeps running. The machine holds no credential for the store and no key of Mynt's. Hosting runs a release only once the build ended verified (Mynt then signs its verification summary).";

// The release as the record gives it: where each signed file is in this sandbox, and what was checked.
function releaseSection(r: PipelineRelease) {
  const { release, verdict } = r;
  const signed = !!release.manifest && !!verdict?.ok;
  return {
    built_once: release.stored,
    stored: release.stored
      ? "Each image was exported once from the engine that built and scanned it (docker save, gzipped) and stored in Mynt's image store under the sha256 of the archive. Mynt's server took that sha256 itself as it streamed the archive out of this sandbox."
      : (release.problem ?? "Nothing was stored for this build"),
    manifest: release.manifest
      ? { format: "sha256sum (one '<sha256>  <file>' line per release file)", path: `${VERIFY_RELEASE_DIR}/SHA256SUMS`, signature_path: `${VERIFY_RELEASE_DIR}/SHA256SUMS.sig`, signature_format: "raw Ed25519 over the manifest's bytes, base64 (cosign verify-blob)", text: release.manifest }
      : null,
    signature: {
      signed,
      algorithm: "ed25519",
      key_id: release.key_id,
      public_key_path: release.manifest ? `${VERIFY_RELEASE_DIR}/mynt-release-key.pem` : null,
      public_key_url: r.public_key_url,
      key_held_by: r.key_held_by,
      verified_by_mynt: verdict ? { ok: verdict.ok, problems: verdict.problems } : null,
      // cosign's own run in this sandbox, on these files, with the public key (verify.sh --verify-release).
      verified_with: release.tool_check,
    },
    provenance: release.provenance
      ? {
          format: "in-toto Statement v1 in a DSSE envelope",
          predicate_type: SLSA_PROVENANCE_TYPE,
          path: `${VERIFY_RELEASE_DIR}/provenance.dsse.json`,
          sha256: envelopePayloadSha256(release.provenance),
          signed,
          subjects: "each image archive by its sha256, and each image by its own digest",
          materials: "the verified source package by its sha256, and each base image by the digest its Dockerfile pins",
          slsa_build_level: SLSA_BUILD_LEVEL,
          slsa_build_level_3_missing: SLSA_BUILD_LEVEL_3_MISSING,
          transparency_log: "none: the signatures are not in a public transparency log",
        }
      : null,
    verification_summary: "Signed by Mynt only when the build ends verified, after this audit; hosting requires it.",
    images: release.images.map((i) => ({
      service: i.service,
      image_digest: i.image_id,
      archive: { file: i.archive.file, sha256: i.archive.sha256, bytes: i.archive.size, path: `${VERIFY_RELEASE_DIR}/${i.archive.file}` },
      signed,
      sbom: i.sbom ? { file: i.sbom.file, sha256: i.sbom.sha256, components: i.sbom.components, in_signed_manifest: true } : null,
    })),
  };
}

const parseJson = <T>(text: string | null): T | null => {
  if (!text) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
};

export function pipelineEvidence(o: { build_id: string; source_sha256: string | null; checks: CheckRow[]; runs: RunRow[]; images: ImagesReport | null; generated_at: string; release?: PipelineRelease | null }) {
  const run = new Map(o.runs.map((r) => [r.check, r]));
  const built = o.images?.built === true;
  const kept = !!o.release?.release.stored;
  return {
    kind: "mynt.pipeline-evidence",
    version: 1,
    produced_by: "Mynt's build verification. The agent that wrote the application had no part in it and never saw this file.",
    generated_at: o.generated_at,
    build_id: o.build_id,
    source: { sha256: o.source_sha256, audited_copy: VERIFY_AUDIT_SRC },
    pipeline: {
      system: "Mynt build verification",
      runs: "on every build, after the coding agent has finished and before this audit, in a clean sandbox the coding agent never had access to, on the source package whose sha256 is above",
      blocking: "a check whose result is fail stops the build: no pull request is opened, and Mynt's hosting runs only builds that passed",
      updates: BUILD_POLICY.dependency_policy.updates,
      the_repository_itself: "has no pipeline files of its own; this verification is the pipeline every build of it goes through",
    },
    // Mynt's written policy: the file every gate below is held to, by version and by the sha256 of its text.
    policy: {
      ...BUILD_POLICY_REF,
      effective_from: BUILD_POLICY.effective_from,
      dependency_policy: BUILD_POLICY.dependency_policy,
      release: BUILD_POLICY.release,
      note: "Each gate's policy_rule, min_severity_to_block and exceptions below are this file's own words. An exception is part of the written policy, not a gap in the gate: the image scan blocks every high or critical vulnerability except the two kinds the policy names, each of which it lists by id on every build.",
    },
    // One row per check Mynt ran, in the order it ran them. A warn never blocks.
    gates: o.checks.map((c) => {
      const r = run.get(c.name);
      const policy = policyGate(c.name);
      return {
        check: c.name,
        gate: GATES[c.name] ?? c.name,
        result: c.status,
        blocking: policy ? policy.blocking : c.name !== "secrets_history",
        min_severity_to_block: policy?.min_severity_to_block ?? null,
        policy_rule: policy?.rule ?? null,
        exceptions: policy?.exceptions ?? [],
        detail: c.detail ?? "",
        tool: r?.tool || null,
        tool_version: r?.tool_version || null,
        command: r?.command ?? null,
        threshold: r?.threshold ?? null,
        started_at: r?.started_at ?? null,
        finished_at: r?.finished_at ?? null,
      };
    }),
    sbom: { source: `${VERIFY_DIR}/sbom.json`, format: "CycloneDX JSON" },
    // Every image Mynt built (or pulled) from the verified source, with its SBOM and scan.
    images: o.images?.images ?? [],
    images_not_scanned: o.images?.skipped ?? [],
    image_coverage: o.images ? (o.images.applicable === false ? "the source has no Compose file or Dockerfile at its root: nothing ships as a container image" : (o.images.coverage ?? null)) : "Mynt's image stage wrote no record",
    // What Mynt stored and signed for this build; null on a Mynt that keeps no images.
    release: o.release ? releaseSection(o.release) : null,
    deployment: kept
      ? RELEASE_DEPLOYMENT
      : o.release
        ? o.images?.applicable === false
          ? "The build ships no container image, so there is nothing for Mynt's hosting to run."
          : "This Mynt keeps images, but nothing was stored for this build, so Mynt's hosting can't run it: hosting runs only a release that was stored, signed and released, and never builds on an app's machine."
        : built
          ? LEGACY_DEPLOYMENT
          : null,
  };
}

/**
 * The same record for a build that has already ended, written from what Mynt kept when it verified it, for the
 * build's production code review. The checks did not run again: the record says so, says when they did run, and
 * gives a path only for a file that is really in the reviewer's sandbox (the release's signed files, and each image's
 * SBOM fetched from the image store and checked against its sha256). The image archives stay in the image store.
 */
export function storedPipelineEvidence(o: {
  build_id: string;
  source_sha256: string | null;
  checks: CheckRow[];
  runs: RunRow[];
  images: ImagesReport | null;
  release: PipelineRelease | null;
  verified_at: string;
  sbom_paths: Record<string, string>;
}) {
  // An image's rows as they were recorded, with the SBOM's path where it is now (or none).
  const images = o.images
    ? {
        ...o.images,
        images: (o.images.images ?? []).map((i) => {
          const { archive: _archive, ...rest } = i as Record<string, unknown>;
          const sbom = rest.sbom as Record<string, unknown> | undefined;
          return { ...rest, ...(sbom ? { sbom: { ...sbom, path: o.sbom_paths[String(rest.service)] ?? null } } : {}) };
        }),
      }
    : null;
  const e = pipelineEvidence({ build_id: o.build_id, source_sha256: o.source_sha256, checks: o.checks, runs: o.runs, images, generated_at: new Date().toISOString(), release: o.release });
  return {
    ...e,
    record_of: `What Mynt kept when it verified this build on ${o.verified_at.slice(0, 10)}, in another sandbox. None of these checks ran again here; each row is the result on record. The source under review is the commit that build pushed, which Mynt confirmed was the verified source before it opened the pull request.`,
    source: { sha256: o.source_sha256, audited_copy: VERIFY_AUDIT_SRC, note: "sha256 is of the source package Mynt verified, not of this checkout's archive" },
    pipeline: { ...e.pipeline, runs: `on every build, after the coding agent has finished, in a clean sandbox the coding agent never had access to. For this build it ran on ${o.verified_at.slice(0, 10)}` },
    sbom: { source: null, format: "CycloneDX JSON", note: "The source's SBOM was made in the verification sandbox and isn't kept. Each image's SBOM is kept with the release: its path is on the image's row when it is in this sandbox" },
    release: e.release
      ? {
          ...e.release,
          images: e.release.images.map((i) => ({ ...i, archive: { ...i.archive, path: null, in: "Mynt's image store, under the sha256 above; not in this sandbox" }, sbom: i.sbom ? { ...i.sbom, path: o.sbom_paths[i.service] ?? null } : null })),
          verification_summary: o.release?.release.summary ? { path: `${VERIFY_RELEASE_DIR}/verification-summary.dsse.json`, signed_at: o.release.release.released_at, result: "PASSED" } : "none: the build has no signed verification summary",
        }
      : null,
  };
}

// Read Mynt's own files in the verification sandbox and write the evidence into the auditor's job folder.
export async function writePipelineEvidence(sandboxes: SandboxHost, sandbox: string, o: { build_id: string; source_sha256: string | null; solana_check?: CheckRow | null; release?: PipelineRelease | null; release_check?: CheckRow | null }) {
  const [report, runs, images] = await Promise.all([
    sandboxes.readFile(sandbox, `${VERIFY_DIR}/report.json`).then((t) => parseJson<{ checks: CheckRow[] }>(t)),
    sandboxes.readFile(sandbox, `${VERIFY_DIR}/pipeline.jsonl`).catch(() => null),
    sandboxes.readFile(sandbox, `${VERIFY_DIR}/images.json`).then((t) => parseJson<ImagesReport>(t)).catch(() => null),
  ]);
  // solana_build is Mynt's own record from before the checks ran, never the row in their report. On a Mynt that keeps
  // images, image_scan is likewise the row Mynt took when the image stage ended.
  const own = o.release?.release.images_report ?? null;
  const rest = (report?.checks ?? [])
    .filter((c) => c.name !== "solana_build")
    .map((c) => (c.name === "image_scan" && own?.check ? { name: c.name, status: own.check.status, detail: own.check.detail } : c));
  const evidence = pipelineEvidence({
    build_id: o.build_id,
    source_sha256: o.source_sha256,
    checks: [...(o.solana_check ? [o.solana_check, ...rest] : rest), ...(o.release_check ? [o.release_check] : [])],
    runs: (runs ?? "").split("\n").map((l) => parseJson<RunRow>(l)).filter((r): r is RunRow => !!r && typeof r.check === "string"),
    images: own ?? images,
    release: o.release ?? null,
    generated_at: new Date().toISOString(),
  });
  await sandboxes.writeFile(sandbox, `${workspaceCwd("build-audit")}/${PIPELINE_EVIDENCE_PATH}`, JSON.stringify(evidence, null, 2));
  return evidence;
}
