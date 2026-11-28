// Mynt's written policy for build verification (schemas/build-verification-policy.json): read once, with the sha256
// of the file as it is on disk, so every record that cites it names the exact text it was held to.
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const BUILD_POLICY_PATH = fileURLToPath(new URL("../schemas/build-verification-policy.json", import.meta.url));
export const BUILD_POLICY_REPO_PATH = "core/schemas/build-verification-policy.json";

export interface PolicyException {
  id: string;
  result: "warn";
  rule: string;
  conditions: string;
  why: string;
}
export interface PolicyGate {
  check: string;
  gate: string;
  tool: string;
  blocking: boolean;
  min_severity_to_block?: "critical" | "high" | "medium" | "low";
  scanned?: string;
  rule: string;
  exceptions?: PolicyException[];
}
export interface BuildPolicy {
  kind: "mynt.build-verification-policy";
  version: string;
  effective_from: string;
  owner: string;
  applies_to: string;
  gates: PolicyGate[];
  dependency_policy: { lockfiles_required: boolean; sbom_required: boolean; sbom_format: string; base_images: string; updates: string };
  release: { build_once: string; signing: string; provenance: string; slsa_build_level: number; slsa_build_level_3_missing: string[] };
}
// What a record carries to cite the policy.
export interface BuildPolicyRef {
  name: string;
  version: string;
  sha256: string;
  path: string;
}

const text = readFileSync(BUILD_POLICY_PATH, "utf8");
export const BUILD_POLICY = JSON.parse(text) as BuildPolicy;
export const BUILD_POLICY_REF: BuildPolicyRef = { name: "build-verification", version: BUILD_POLICY.version, sha256: createHash("sha256").update(text).digest("hex"), path: BUILD_POLICY_REPO_PATH };
const GATE = new Map(BUILD_POLICY.gates.map((g) => [g.check, g]));
export const policyGate = (check: string): PolicyGate | undefined => GATE.get(check);
