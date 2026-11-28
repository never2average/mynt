import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

process.env.MYNT_VAULT_KEY ??= randomBytes(32).toString("base64");
const { LocalConfidentialHost } = await import("../dist/confidential/local.js");
const { RELEASE_SIGNING_KEY, PURPOSES } = await import("../dist/confidential/host.js");
const R = await import("../dist/release.js");
const { manifestFiles, verifyRelease, releaseView } = await import("../dist/build-releases.js");
const { BUILD_POLICY, BUILD_POLICY_REF, BUILD_POLICY_PATH, policyGate } = await import("../dist/build-policy.js");
const { DIRECT_DEPLOY_RELEASE, releaseTag } = await import("../dist/hosting.js");

const sha256 = (v) => createHash("sha256").update(v).digest("hex");
const host = new LocalConfidentialHost();
const key = await R.releaseKey(host);

// A release as Mynt records it: two images, their archives' digests, their SBOMs, the Compose file.
const ARCHIVES = { api: Buffer.from("the api image, saved and gzipped"), web: Buffer.from("the web image, saved and gzipped") };
const image = (service) => ({
  service,
  name: service,
  source: "build",
  ref: `mynt-verify/${service}:aaaaaaaaaaaa`,
  image_id: `sha256:${sha256(`config of ${service}`)}`,
  archive: { file: `${service}.tar.gz`, sha256: sha256(ARCHIVES[service]), size: ARCHIVES[service].length, key: `images/sha256/${sha256(ARCHIVES[service])}.tar.gz` },
  dockerfile: `${service}/Dockerfile`,
  base_images: [{ ref: `node:22-alpine@sha256:${"1".repeat(64)}`, pinned: true, final: true }, ...(service === "web" ? [{ ref: "caddy:2-alpine", pinned: false, final: false }] : [])],
  sbom: { file: `${service}.cdx.json`, sha256: sha256(`sbom of ${service}`), components: 212, key: `builds/b/${service}.cdx.json` },
  scan: { tool: "grype", tool_version: "0.121.3", critical: 0, high: 1, medium: 2, low: 3, blocking: [], unfixable: ["CVE-1 high in x 1 (no fixed version yet)"], publisher_built: [] },
  size_bytes: 123456789,
});
const SOURCE = sha256("the verified source package");
const COMPOSE = { file: "compose.yaml", sha256: sha256("services: {}\n"), text: "services: {}\n" };
const CHECKS = [
  { name: "tests", status: "pass", detail: "npm test passed", tool: "npm", tool_version: "10.9.2" },
  { name: "image_scan", status: "warn", detail: "no high or critical vulnerability this build's Dockerfiles can fix", tool: "grype", tool_version: "0.121.3" },
];

async function signedRelease(over = {}) {
  const r = { build_id: "2b0c6a52-0000-4000-8000-000000000000", app_id: null, source_sha256: SOURCE, images_report: null, images: [image("api"), image("web")], compose: COMPOSE, stored: true, bytes: 64, ...over };
  const manifest = R.releaseManifest(manifestFiles(r));
  const provenance = await R.signStatement(
    host,
    R.provenanceStatement({
      build_id: r.build_id,
      app_id: null,
      builder_id: "https://mynt.example/.well-known/mynt-release-key.json",
      mynt_version: R.MYNT_VERSION,
      source: { sha256: SOURCE, repository: "acme/app", branch: "mynt/build-x" },
      compose: r.compose ? { file: r.compose.file, sha256: r.compose.sha256 } : null,
      images: r.images,
      checks: CHECKS,
      tools: { syft: "1.18.1", grype: "0.121.3" },
      policy: BUILD_POLICY_REF,
      started_at: "2026-11-28T10:00:00.000Z",
      finished_at: "2026-11-28T10:20:00.000Z",
    }),
  );
  const statement = R.openEnvelope(key, provenance);
  const summary = await R.signStatement(
    host,
    R.verificationSummary({ build_id: r.build_id, verifier_id: "https://mynt.example/.well-known/mynt-release-key.json", mynt_version: R.MYNT_VERSION, subjects: statement.subject, provenance_sha256: R.envelopePayloadSha256(provenance), policy: BUILD_POLICY_REF, audit: "passed", verified_at: "2026-11-28T10:40:00.000Z" }),
  );
  return { ...r, manifest, manifest_signature: await R.signManifest(host, manifest), provenance, summary, key_id: key.key_id, public_key: key.public_key, tool_check: null, problem: null, signed_at: "2026-11-28T10:20:00.000Z", released_at: "2026-11-28T10:40:00.000Z", collected_at: null, collected_reason: null, created_at: "2026-11-28T10:00:00.000Z" };
}

test("the release key lives in the confidential host under a name of its own, and is published in the forms verifiers take", async () => {
  assert.equal(RELEASE_SIGNING_KEY, "release-signer");
  // The service's own policy (part of its measured image) lets Mynt's server sign with it and read its public half.
  const policy = JSON.parse(readFileSync(new URL("../../deploy/confidential/policy.json", import.meta.url), "utf8"));
  assert.deepEqual(policy.callers["mynt-core"].sign, ["sealed", "release-signer"]);
  assert.ok(policy.callers["mynt-core"].public_key.includes("release-signer"));
  assert.ok(!policy.callers["mynt-core"].sign.includes("health-attester"), "the health attester still signs nothing a caller hands over");
  assert.deepEqual(Object.keys(policy.purposes).sort(), Object.keys(PURPOSES).sort());
  assert.match(readFileSync(new URL("../../deploy/confidential/src/nitro.mjs", import.meta.url), "utf8"), /signingNames: \["health-attester", "release-signer"\]/);
  // One key, whoever asks; another name is another key.
  assert.equal(key.public_key, await host.publicKey("release-signer"));
  assert.notEqual(key.public_key, await host.publicKey("health-attester"));
  // PEM (SubjectPublicKeyInfo) for cosign and openssl; the key id is the sha256 of that structure.
  const spki = createPublicKey(key.pem).export({ format: "der", type: "spki" });
  assert.equal(key.key_id, sha256(spki));
  assert.equal(createPublicKey(key.pem).asymmetricKeyType, "ed25519");
  const published = await R.publishedReleaseKey(host);
  assert.equal(published.keys[0].pem, key.pem);
  assert.match(published.held_by, /Mynt's own server process \(the local confidential host\): nothing about where this key lives is attested/);
  assert.equal(published.slsa_build_level, 2);
  assert.match(published.verify.manifest, /^cosign verify-blob --key mynt-release-key\.pem --signature SHA256SUMS\.sig --insecure-ignore-tlog=true SHA256SUMS && sha256sum -c SHA256SUMS$/);
});

test("the manifest is sha256sum's format, signed so cosign, openssl and Node each verify it; a changed byte is refused", async () => {
  const r = await signedRelease();
  assert.equal(
    r.manifest,
    [
      `${r.images[0].archive.sha256}  api.tar.gz`,
      `${r.images[0].sbom.sha256}  api.cdx.json`,
      `${COMPOSE.sha256}  compose.yaml`,
      `${SOURCE}  source.tgz`,
      `${r.images[1].archive.sha256}  web.tar.gz`,
      `${r.images[1].sbom.sha256}  web.cdx.json`,
    ]
      .sort((a, b) => (a.split("  ")[1] < b.split("  ")[1] ? -1 : 1))
      .map((l) => `${l}\n`)
      .join(""),
  );
  assert.deepEqual(R.parseManifest(r.manifest).map((f) => f.name), ["api.cdx.json", "api.tar.gz", "compose.yaml", "source.tgz", "web.cdx.json", "web.tar.gz"]);
  // The raw Ed25519 signature over the manifest's bytes, base64: what `cosign verify-blob --signature` takes.
  const sig = Buffer.from(r.manifest_signature.signature, "base64");
  assert.equal(sig.length, 64);
  assert.ok(verify(null, Buffer.from(r.manifest), createPublicKey(key.pem), sig));
  assert.ok(R.verifyBlob(key, r.manifest, r.manifest_signature));
  assert.ok(!R.verifyBlob(key, r.manifest.replace("api.tar.gz", "apx.tar.gz"), r.manifest_signature), "a changed name");
  assert.ok(!R.verifyBlob(key, r.manifest.replace(/^./, (c) => (c === "0" ? "1" : "0")), r.manifest_signature), "a changed digest");
  assert.ok(!R.verifyBlob(R.releaseKeyFromRaw(await host.publicKey("another-key")), r.manifest, r.manifest_signature), "another key");
  assert.throws(() => R.releaseManifest([{ name: "../x", sha256: "a".repeat(64) }]), /Not a release file name/);
  assert.throws(() => R.releaseManifest([{ name: "a", sha256: "nope" }]), /has no sha256/);
  assert.throws(() => R.releaseManifest([{ name: "a", sha256: "a".repeat(64) }, { name: "a", sha256: "b".repeat(64) }]), /Two release files/);

  // openssl, exactly as an app's machine runs it (hosting.ts DIRECT_DEPLOY_RELEASE).
  const dir = mkdtempSync(join(tmpdir(), "mynt-release-"));
  try {
    writeFileSync(join(dir, "SHA256SUMS"), r.manifest);
    writeFileSync(join(dir, "SHA256SUMS.sig"), sig);
    writeFileSync(join(dir, "key.pem"), key.pem);
    const check = (file) => spawnSync("openssl", ["pkeyutl", "-verify", "-pubin", "-inkey", join(dir, "key.pem"), "-rawin", "-in", join(dir, file), "-sigfile", join(dir, "SHA256SUMS.sig")]).status;
    assert.equal(check("SHA256SUMS"), 0, "openssl verifies Mynt's signature with the published key");
    writeFileSync(join(dir, "tampered"), r.manifest.replace("web.tar.gz", "wex.tar.gz"));
    assert.notEqual(check("tampered"), 0, "and refuses a changed manifest");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the provenance is an in-toto statement with a SLSA v1 predicate in a DSSE envelope: subjects, materials, builder, checks", async () => {
  const r = await signedRelease();
  const e = r.provenance;
  assert.equal(e.payloadType, "application/vnd.in-toto+json");
  assert.deepEqual(Object.keys(e).sort(), ["payload", "payloadType", "signatures"]);
  assert.deepEqual(e.signatures.map((s) => s.keyid), [""], "keyid empty, as cosign writes it for a key it was handed");
  // The signature is over DSSE's pre-authentication encoding of the payload, not the payload alone.
  const payload = Buffer.from(e.payload, "base64");
  const pae = Buffer.concat([Buffer.from(`DSSEv1 28 application/vnd.in-toto+json ${payload.length} `), payload]);
  assert.ok(verify(null, pae, createPublicKey(key.pem), Buffer.from(e.signatures[0].sig, "base64")));
  assert.ok(!verify(null, payload, createPublicKey(key.pem), Buffer.from(e.signatures[0].sig, "base64")));

  const s = R.openEnvelope(key, e);
  assert.equal(s._type, "https://in-toto.io/Statement/v1");
  assert.equal(s.predicateType, "https://slsa.dev/provenance/v1");
  // Subjects: each archive (the file that is stored and fetched) and each image's own digest.
  assert.deepEqual(s.subject, [
    { name: "api.tar.gz", digest: { sha256: r.images[0].archive.sha256 } },
    { name: "web.tar.gz", digest: { sha256: r.images[1].archive.sha256 } },
    { name: "image:api", digest: { sha256: r.images[0].image_id.slice(7) } },
    { name: "image:web", digest: { sha256: r.images[1].image_id.slice(7) } },
  ]);
  const def = s.predicate.buildDefinition;
  assert.equal(def.buildType, "urn:mynt:build-verification:v1");
  assert.deepEqual(def.externalParameters.source, { sha256: SOURCE, repository: "acme/app", branch: "mynt/build-x" });
  // Materials: the verified source by its sha256, and each base image; a digest only where the Dockerfile pins one.
  assert.deepEqual(def.resolvedDependencies[0].digest, { sha256: SOURCE });
  assert.deepEqual(def.resolvedDependencies.find((d) => d.uri?.startsWith("docker://node")), { uri: `docker://node:22-alpine@sha256:${"1".repeat(64)}`, digest: { sha256: "1".repeat(64) }, annotations: { pinned_by_digest: true } });
  assert.deepEqual(def.resolvedDependencies.find((d) => d.uri === "docker://caddy:2-alpine"), { uri: "docker://caddy:2-alpine", annotations: { pinned_by_digest: false } });
  assert.deepEqual(def.internalParameters.policy, BUILD_POLICY_REF);
  assert.equal(def.internalParameters.slsa_build_level, 2);
  const run = s.predicate.runDetails;
  assert.equal(run.builder.id, "https://mynt.example/.well-known/mynt-release-key.json");
  assert.equal(run.metadata.invocationId, r.build_id);
  // Every check with its tool, version and result, and each image's scan, as a byproduct with its own digest.
  const checks = run.byproducts.find((b) => b.name === "mynt-checks.json");
  assert.equal(checks.digest.sha256, sha256(Buffer.from(checks.content, "base64")));
  const kept = JSON.parse(Buffer.from(checks.content, "base64").toString("utf8"));
  assert.deepEqual(kept.checks, CHECKS);
  assert.deepEqual(kept.images.map((i) => [i.service, i.scan.high]), [["api", 1], ["web", 1]]);
  assert.deepEqual(run.byproducts.filter((b) => b.mediaType === "application/vnd.cyclonedx+json").map((b) => b.name), ["api.cdx.json", "web.cdx.json"]);

  // Tampering: a changed payload, a signature by another key, another payload type.
  const other = JSON.parse(payload.toString("utf8"));
  other.subject[0].digest.sha256 = "f".repeat(64);
  assert.equal(R.openEnvelope(key, { ...e, payload: Buffer.from(JSON.stringify(other)).toString("base64") }), null);
  assert.equal(R.openEnvelope(R.releaseKeyFromRaw(await host.publicKey("another-key")), e), null);
  assert.equal(R.openEnvelope(key, { ...e, payloadType: "text/plain" }), null);
  assert.equal(R.openEnvelope(key, null), null);

  // A build that ships no image is still a release of its source.
  const bare = R.provenanceStatement({ build_id: "b", app_id: null, builder_id: "urn:mynt:build-verification", mynt_version: "0", source: { sha256: SOURCE, repository: null, branch: null }, compose: null, images: [], checks: [], tools: {}, policy: BUILD_POLICY_REF, started_at: "", finished_at: "" });
  assert.deepEqual(bare.subject, [{ name: "source.tgz", digest: { sha256: SOURCE } }]);
});

test("a stored release is checked against the key: a swapped digest, an unsigned image, a missing summary or a removed archive each refuse it", async () => {
  const r = await signedRelease();
  assert.deepEqual(verifyRelease(r, key, { released: true }), { ok: true, problems: [], key_id: key.key_id });
  const bad = (change, o = { released: true }) => verifyRelease(change(structuredClone(r)), key, o).problems.join(" | ");
  // The record changed after signing: the archive's digest, the image's own digest, an image added or dropped.
  assert.match(bad((x) => ((x.images[0].archive.sha256 = "f".repeat(64)), x)), /its manifest doesn't list the files on record \| its provenance doesn't name api's archive/);
  assert.match(bad((x) => ((x.images[1].image_id = `sha256:${"e".repeat(64)}`), x)), /its provenance doesn't name web's image digest/);
  assert.match(bad((x) => (x.images.push({ ...x.images[0], service: "extra", name: "extra", archive: { ...x.images[0].archive, file: "extra.tar.gz" }, sbom: null }), x)), /manifest doesn't list the files on record/);
  // The manifest itself changed (to match a swapped archive): its signature no longer verifies.
  assert.match(bad((x) => ((x.manifest = x.manifest.replace(x.images[0].archive.sha256, "f".repeat(64))), (x.images[0].archive.sha256 = "f".repeat(64)), x)), /the signature on its manifest doesn't verify/);
  assert.match(bad((x) => ((x.provenance.signatures[0].sig = x.summary.signatures[0].sig), x)), /the signature on its provenance doesn't verify/);
  // Signed with a key that isn't Mynt's release key.
  const elsewhere = R.releaseKeyFromRaw(await host.publicKey("another-key"));
  assert.match(verifyRelease(r, elsewhere).problems.join(" | "), /signed with a key that isn't Mynt's release key now/);
  // Hosting needs the verification summary: a build that was signed but didn't end verified has none.
  assert.equal(verifyRelease({ ...r, summary: null, released_at: null }, key).ok, true, "signed, for the auditor to read");
  assert.match(bad((x) => ((x.summary = null), x)), /no verification summary signed by Mynt \(the build didn't end verified\)/);
  assert.match(bad((x) => ((x.summary = x.provenance), x)), /verification summary isn't about this provenance/);
  assert.match(bad((x) => ((x.collected_at = "2026-12-20T00:00:00.000Z"), (x.collected_reason = "its build ended blocked"), x)), /its images were removed from Mynt's image store on 2026-12-20 \(its build ended blocked\)/);
  assert.deepEqual(verifyRelease({ ...r, manifest: null }, key).problems, ["Mynt never signed it"]);
  // The summary is a SLSA verification summary about exactly this provenance.
  const vsa = R.openEnvelope(key, r.summary);
  assert.equal(vsa.predicateType, "https://slsa.dev/verification_summary/v1");
  assert.deepEqual([vsa.predicate.verificationResult, vsa.predicate.verifiedLevels, vsa.predicate.inputAttestations[0].digest.sha256], ["PASSED", ["SLSA_BUILD_LEVEL_2"], R.envelopePayloadSha256(r.provenance)]);
  assert.deepEqual(vsa.predicate.policy, { uri: `urn:mynt:policy:build-verification:${BUILD_POLICY.version}`, digest: { sha256: BUILD_POLICY_REF.sha256 } });

  // What a developer sees: each image with its digests, never a store key or a link.
  const view = releaseView(r, key);
  assert.deepEqual([view.state, view.signed, view.built_once, view.provenance.slsa_build_level], ["released", true, true, 2]);
  assert.deepEqual(view.images[0], {
    service: "api",
    source: "build",
    image_digest: r.images[0].image_id,
    archive_sha256: r.images[0].archive.sha256,
    archive_bytes: r.images[0].archive.size,
    image_bytes: 123456789,
    stored: true,
    signed: true,
    base_images: r.images[0].base_images,
    scan: { critical: 0, high: 1, medium: 2, low: 3, fails_the_build: 0, no_fix_available: 1, publisher_compiled: 0, tool: "grype 0.121.3" },
    sbom: { format: "CycloneDX", components: 212, sha256: r.images[0].sbom.sha256, kept: true },
  });
  assert.ok(!JSON.stringify(view).includes("images/sha256/"), "no store keys");
  const tampered = releaseView({ ...r, images: [{ ...r.images[0], image_id: `sha256:${"e".repeat(64)}` }, r.images[1]] }, key);
  assert.deepEqual([tampered.signed, tampered.images[0].signed], [false, false]);
});

test("the written policy covers every gate, says what the image scan blocks and its two exceptions, and claims Build L2 with what L3 still needs", () => {
  assert.equal(BUILD_POLICY_REF.sha256, sha256(readFileSync(BUILD_POLICY_PATH)));
  assert.match(BUILD_POLICY.version, /^\d+\.\d+\.\d+$/);
  for (const check of ["source", "tests", "lint_typecheck", "secrets_scan", "secrets_history", "dependency_audit", "static_scan", "sbom", "image_scan", "solana_build", "solana_tests", "disclosures", "release"]) assert.ok(policyGate(check), `the policy has a gate for ${check}`);
  const scan = policyGate("image_scan");
  assert.deepEqual([scan.tool, scan.blocking, scan.min_severity_to_block], ["grype", true, "high"]);
  assert.deepEqual(scan.exceptions.map((e) => [e.id, e.result]), [["no-fix-available", "warn"], ["publisher-compiled", "warn"]]);
  for (const e of scan.exceptions) for (const k of ["rule", "conditions", "why"]) assert.ok(e[k].length > 40, `${e.id} states its ${k}`);
  assert.equal(policyGate("secrets_history").blocking, false);
  assert.equal(BUILD_POLICY.dependency_policy.lockfiles_required, true);
  assert.equal(BUILD_POLICY.release.slsa_build_level, 2);
  assert.equal(BUILD_POLICY.release.slsa_build_level_3_missing.length, 3);
});

// The deploy script itself, run for real: bash, openssl, sha256sum and curl as they are on a machine; only docker is a
// stand-in that records what it was asked to do. The archives are served from files (curl reads file:// links).
function machine(r, { archives = ARCHIVES, images = r.images, signature = r.manifest_signature.signature, manifest = r.manifest, compose = "" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "mynt-machine-"));
  const bin = join(root, "bin");
  const store = join(root, "store");
  for (const d of [bin, store, join(root, "home")]) mkdirSync(d, { recursive: true });
  writeFileSync(
    join(bin, "docker"),
    `#!/bin/bash
echo "docker $*" >> "$STUB/calls.log"
case "$1 $2" in
  "image inspect") t="\${@: -1}"; f="$STUB/tags/$(echo "$t" | tr '/:' '__')"; [ -f "$f" ] || exit 1; [ "$3" = "-f" ] && cat "$f"; exit 0;;
  "image prune") exit 0;;
esac
case "$1" in
  load) echo "Loaded image: loaded/$(basename "$3" .tar.gz.part):x"; exit 0;;
  tag) mkdir -p "$STUB/tags"; echo "sha256:$(echo "$2" | sha256sum | cut -d' ' -f1)" > "$STUB/tags/$(echo "$3" | tr '/:' '__')"; exit 0;;
esac
exit 0
`,
  );
  chmodSync(join(bin, "docker"), 0o755);
  const lines = images.map((i) => {
    writeFileSync(join(store, i.archive.file), archives[i.service]);
    return `${i.archive.sha256} ${i.archive.file} ${releaseTag(i.name, i.archive.sha256)} file://${join(store, i.archive.file)}`;
  });
  const run = () => {
    const out = spawnSync("bash", ["-c", DIRECT_DEPLOY_RELEASE], {
      env: {
        PATH: `${bin}:${process.env.PATH}`,
        HOME: join(root, "home"),
        STUB: root,
        NAME: "mynt-app-2b0c6a52",
        PORT: "9000",
        RUNTIME: "runc",
        RELEASE_ID: sha256(manifest).slice(0, 16),
        RELEASE_MANIFEST: manifest,
        RELEASE_SIGNATURE: signature,
        RELEASE_PUBLIC_KEY: key.pem,
        RELEASE_IMAGES: lines.join("\n"),
        COMPOSE_TEXT: compose,
        COMPOSE_OVERRIDE: compose ? '{"services":{}}' : "",
        MYNT_API_KEY: "mynt_test_injected_at_edge",
        MYNT_BASE_URL: "https://mynt.example/v1",
      },
    });
    const calls = existsSync(join(root, "calls.log")) ? readFileSync(join(root, "calls.log"), "utf8").trim().split("\n") : [];
    return { status: out.status, stdout: out.stdout.toString(), stderr: out.stderr.toString(), calls };
  };
  return { root, run, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

test("a machine verifies Mynt's signature and each archive's digest before it starts anything, then runs the loaded images, never pulling or building", async () => {
  const r = await signedRelease();
  const m = machine(r, { compose: '{"services":{"api":{"image":"x"}}}' });
  try {
    const out = m.run();
    assert.equal(out.status, 0, out.stdout + out.stderr);
    const lines = out.stdout.trim().split("\n");
    assert.equal(lines[0], "verified Mynt's signature on the release manifest");
    // What Mynt reads back: each image's tag, the sha256 of the archive that passed, and the id the engine gave it.
    for (const i of r.images) assert.match(out.stdout, new RegExp(`^image ${releaseTag(i.name, i.archive.sha256)} ${i.archive.sha256} sha256:[0-9a-f]{64}$`, "m"));
    assert.match(lines.at(-1), /^running mynt-app-2b0c6a52 from release [0-9a-f]{16}$/);
    // The order: nothing is loaded before its archive was hashed, and nothing starts before every image is loaded.
    const up = out.calls.findIndex((c) => c.startsWith("docker compose"));
    assert.ok(out.calls.filter((c) => c.startsWith("docker load")).length === 2 && out.calls.every((c, i) => !c.startsWith("docker load") || i < up));
    assert.match(out.calls[up], /^docker compose -p mynt-app-2b0c6a52 --project-directory \S+ -f compose\.mynt\.json -f \.mynt-override\.json up -d --no-build --pull never --remove-orphans --wait --wait-timeout 300$/);
    assert.ok(!out.calls.some((c) => /^docker (build|pull)\b/.test(c)), "nothing is built or pulled on the machine");
    assert.ok(!existsSync(join(m.root, "home/releases/mynt-app-2b0c6a52/api.tar.gz.part")), "the fetched archive is removed once loaded");
    // Running the same release again fetches nothing: the tags exist only for archives that passed.
    const again = m.run();
    assert.equal(again.status, 0);
    assert.equal(again.calls.filter((c) => c.startsWith("docker load")).length, 2, "no second load");
  } finally {
    m.cleanup();
  }
  // An app with one Dockerfile and no Compose file: run from the loaded tag, hardened, never pulled.
  const single = await signedRelease({ images: [image("api")], compose: null });
  const one = machine(single);
  try {
    const out = one.run();
    assert.equal(out.status, 0, out.stdout + out.stderr);
    const ran = out.calls.find((c) => c.startsWith("docker run"));
    assert.match(ran, new RegExp(`--pull never --runtime runc .*--read-only .*--cap-drop ALL .*-p 9000:8080 .* ${releaseTag("api", single.images[0].archive.sha256)}$`));
  } finally {
    one.cleanup();
  }
});

test("a machine refuses a release that doesn't verify, says which check failed, and starts nothing", async () => {
  const r = await signedRelease();
  const refused = (opts, code, words) => {
    const m = machine(r, opts);
    try {
      const out = m.run();
      assert.equal(out.status, code, out.stdout + out.stderr);
      assert.match(out.stdout, words);
      assert.ok(!out.calls.some((c) => /^docker (compose|run|rm)\b/.test(c)), `nothing was started or stopped: ${out.calls.join("; ")}`);
      return out;
    } finally {
      m.cleanup();
    }
  };
  // The archive in the store isn't the one Mynt signed for: fetched, hashed, refused, removed, never loaded.
  const swapped = refused({ archives: { ...ARCHIVES, web: Buffer.from("some other bytes") } }, 43, /^refused: web\.tar\.gz hashes to [0-9a-f]{64}, not the [0-9a-f]{64} the signed manifest lists$/m);
  assert.deepEqual(swapped.calls.filter((c) => c.startsWith("docker load")).map((c) => c.split(" ").pop()), ["api.tar.gz.part"], "only the archive that passed was loaded");
  // The manifest was changed to match the swapped archive: Mynt's signature no longer verifies, before anything is fetched.
  const forged = r.manifest.replace(r.images[1].archive.sha256, sha256("some other bytes"));
  const unsigned = refused({ manifest: forged }, 41, /^refused: Mynt's signature on the release manifest doesn't verify on this machine/m);
  assert.deepEqual(unsigned.calls, [], "docker was never asked for anything");
  refused({ signature: Buffer.alloc(64).toString("base64") }, 41, /signature on the release manifest doesn't verify/);
  // An image the signed manifest doesn't list at that digest.
  const stray = { ...r.images[1], archive: { ...r.images[1].archive, sha256: sha256("stray") } };
  refused({ images: [r.images[0], stray], archives: { ...ARCHIVES, web: Buffer.from("stray") } }, 42, /^refused: web\.tar\.gz isn't in the signed manifest with that sha256$/m);
});
