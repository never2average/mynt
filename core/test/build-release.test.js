import { test } from "node:test";
import assert from "node:assert/strict";
import { createPublicKey, randomBytes, randomUUID, verify } from "node:crypto";
import { PGlite } from "@electric-sql/pglite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CATALOG } from "./helpers.js";
import { blobFetch, giveRelease, imageStage, memoryImageStore, sha256 } from "./release-standins.js";

process.env.MYNT_VAULT_KEY ??= randomBytes(32).toString("base64");
const { BuildService, buildConfigFromEnv } = await import("../dist/builds.js");
const { createServer } = await import("../dist/server.js");
const { Store } = await import("../dist/store.js");
const { LocalConfidentialHost } = await import("../dist/confidential/local.js");
const { collectImages, getRelease, verifyRelease } = await import("../dist/build-releases.js");
const { imageKey, sbomKey } = await import("../dist/image-store.js");
const { HostingService } = await import("../dist/hosting.js");
const R = await import("../dist/release.js");
const { BUILD_POLICY_REF } = await import("../dist/build-policy.js");

// Build once: a build's images are built before the checks, stored by Mynt under the digests it took, signed with a
// provenance statement, checked, and released only when the build ends verified. The sandbox host is a stand-in whose
// shell commands are matched by what they do; the image store keeps objects in memory; signing is the real thing, in
// the local confidential host.
const SHA = "a".repeat(64);
const TREE = "b".repeat(64);
const COMMIT = "c".repeat(40);
const V = "/home/user/mynt-verify";
const A = "/home/user/mynt-agent";
const BUILD = "/home/user/workspaces/coding-build";
const AUDIT = "/home/user/workspaces/build-audit";
const host = new LocalConfidentialHost();
const key = await R.releaseKey(host);

function fakeSandboxHost() {
  const sandboxes = new Map();
  let n = 0;
  const fake = {
    sandboxes,
    blobs: new Map(),
    // What cosign would say in the sandbox: here the same check, done with Node on the files Mynt wrote there.
    cosign(s) {
      const f = (name) => s.files.get(`${V}/release/${name}`);
      const pub = createPublicKey(f("mynt-release-key.pem"));
      const manifest = verify(null, Buffer.from(f("SHA256SUMS")), pub, Buffer.from(f("SHA256SUMS.sig"), "base64"));
      const e = JSON.parse(f("provenance.dsse.json"));
      const payload = Buffer.from(e.payload, "base64");
      const pae = Buffer.concat([Buffer.from(`DSSEv1 ${e.payloadType.length} ${e.payloadType} ${payload.length} `), payload]);
      const provenance = verify(null, pae, pub, Buffer.from(e.signatures[0].sig, "base64"));
      const ok = manifest && provenance && !fake.cosignRefuses;
      s.files.set(`${V}/release-check.json`, JSON.stringify({ ok, detail: ok ? "cosign 2.5.3 verified Mynt's signature on the release manifest and the signed SLSA provenance of 2 image archive(s) with Mynt's published key" : "cosign verify-blob refused the manifest's signature", tool: "cosign", tool_version: "2.5.3", archives: 2 }));
    },
    async createSandbox(opts) {
      const id = `sbx_${++n}`;
      sandboxes.set(id, { id, state: "provisioning", opts, files: new Map(), commands: [], stopped: false, running: true, agentRunning: false });
      return { id, state: "provisioning" };
    },
    async getSandbox(id) {
      return sandboxes.get(id);
    },
    async writeFile(id, path, content) {
      sandboxes.get(id).files.set(path, content);
    },
    async readFile(id, path) {
      return sandboxes.get(id).files.get(path) ?? null;
    },
    async host(id, port) {
      return { url: `https://${id}-${port}.preview.example` };
    },
    async costDollars() {
      return 0;
    },
    async stop(id) {
      sandboxes.get(id).stopped = true;
    },
    async exec(id, command, opts = {}) {
      const s = sandboxes.get(id);
      s.commands.push(command);
      if (command.includes("tar --exclude")) return { exitCode: 0, stdout: `${SHA}  /home/user/mynt-out/app.tgz\n`, stderr: "" };
      const stat = command.match(/stat -c %s '([^']+)'$/);
      if (stat) return fake.blobs.has(stat[1]) ? { exitCode: 0, stdout: `${fake.blobs.get(stat[1]).length}\n`, stderr: "" } : { exitCode: 1, stdout: "", stderr: "" };
      if (command.includes("verify.sh --audit-copy")) return { exitCode: 0, stdout: `audit-copy ${TREE}\n`, stderr: "" };
      if (command.includes("verify.sh --rehash")) return (s.files.set(`${V}/changed.txt`, ""), { exitCode: 0, stdout: `rehash ${TREE}\n`, stderr: "" });
      if (command.includes("verify.sh --verify-release")) return (fake.cosign(s), { exitCode: 0, stdout: "", stderr: "" });
      if (command.includes("[r]unner.mjs")) return ((s.agentRunning = false), { exitCode: 0, stdout: "", stderr: "" });
      if (command.includes("verify.sh") && opts.detached) return { processId: 7, exitCode: null, stdout: "", stderr: "" };
      if (command.includes("scripts/dev_preview.sh")) return { exitCode: 0, stdout: "no-web\n", stderr: "" };
      if (command.includes("runner.mjs")) return ((s.agentRunning = true), { processId: 99, exitCode: null, stdout: "", stderr: "" });
      if (command.includes("git rev-parse")) return { exitCode: 0, stdout: `${COMMIT}\n`, stderr: "" };
      return { exitCode: 0, stdout: "", stderr: "" };
    },
    async commandStatus(id, processId) {
      const running = processId === 99 ? sandboxes.get(id).agentRunning : sandboxes.get(id).running;
      return { running, exitCode: running ? null : 0 };
    },
    async downloadUrl(id, path) {
      return `https://files.example/${id}${path}`;
    },
    write(id, path, value) {
      sandboxes.get(id).files.set(path, typeof value === "string" ? value : JSON.stringify(value));
    },
    finishAgent(id) {
      const s = sandboxes.get(id);
      s.agentRunning = false;
      s.files.set(`${A}/state.json`, JSON.stringify({ session_id: "s1", cost_usd: 0, turns: 1, sent: 1, last_subtype: "success", done: true, exit_code: 0, error: null }));
    },
  };
  return fake;
}

const repos = {
  prs: [],
  installationFor: async (repo) => (repo === "acme/savings-app" ? 42 : null),
  tokenFor: async () => ({ token: "ghs_short_lived", expires_at: new Date(Date.now() + 3600e3).toISOString() }),
  installUrl: () => "https://github.com/apps/mynt-builder/installations/new",
  installationAccount: async (id) => (id === 42 ? { login: "acme", type: "Organization" } : null),
  async openPullRequest(repo) {
    this.prs.push(repo);
    return `https://github.com/${repo}/pull/7`;
  },
};

async function setup({ store: imageStore = memoryImageStore(), audit = "maxwell" } = {}) {
  const pg = new PGlite();
  const db = { query: (s, p) => pg.query(s, p), exec: (s) => pg.exec(s), close: () => pg.close() };
  const store = await Store.open(db, CATALOG);
  const sandboxes = fakeSandboxHost();
  const builds = await BuildService.open(db, store, sandboxes, repos, { ...buildConfigFromEnv({ BUILD_AUDIT: audit, BUILD_AUDIT_WORKFLOWS: "probe-cicd-env" }), publicUrl: "https://mynt.example.com", agentBackend: { kind: "anthropic", apiKey: "sk-ant-test" } });
  builds.confidential = host;
  builds.imageStore = () => imageStore;
  builds.releaseFetch = blobFetch(sandboxes.blobs);
  const user = (await store.createUser("Dev", ["developer"])).user;
  const [c, s] = InMemoryTransport.createLinkedPair();
  await createServer(store, user, { builds }).connect(s);
  const dev = new Client({ name: "test", version: "0" });
  await dev.connect(c);
  const call = async (name, args = {}) => {
    const res = await dev.callTool({ name, arguments: args });
    const data = JSON.parse(res.content[0].text);
    if (name === "connect_repository" && data.connected === true) await pg.query("UPDATE financial_products.repo_connections SET approval = 'approved' WHERE repository = $1", [args.repository.toLowerCase()]);
    return { isError: res.isError ?? false, data };
  };
  const app = (await call("create_app", { name: "Saver", description: "Savings ideas", audience: "Savers", product_ids: ["fixed-deposit"] })).data;
  await call("connect_repository", { repository: "acme/savings-app" });
  return { pg, db, store, builds, sandboxes, imageStore, call, app, user };
}

const CHECKS = [
  { name: "source", status: "pass" },
  { name: "tests", status: "pass", detail: "npm test passed" },
  { name: "secrets_scan", status: "pass" },
  { name: "dependency_audit", status: "pass" },
  { name: "sbom", status: "pass", detail: "CycloneDX SBOM generated" },
  // What the file in the sandbox says after the app's code ran: Mynt uses its own copy of the image scan instead.
  { name: "image_scan", status: "pass", detail: "rewritten by something the tests started" },
  { name: "disclosures", status: "pass" },
];
const RUNS = [
  { check: "tests", tool: "npm", tool_version: "10.9.2", command: "npm ci from the committed package-lock.json, then npm test", threshold: "the app's own test suite must pass", started_at: "2026-11-28T10:07:00Z", finished_at: "2026-11-28T10:08:00Z" },
  { check: "image_scan", tool: "grype", tool_version: "0.121.3", command: "docker build of each image the app ships, once", threshold: "a high or critical vulnerability this build's Dockerfile can fix fails", started_at: "2026-11-28T10:05:00Z", finished_at: "2026-11-28T10:06:30Z" },
];
const cleanAudit = { complete: true, workflows_run: ["probe-cicd-env"], skipped: [], counts: { critical: 0, high: 0, medium: 0, low: 2 }, findings: [], summary: "No blocking findings" };
const settle = () => new Promise((r) => setTimeout(r, 30));

// One build, from start to Mynt's decision. `stage`: what the image stage wrote and left in the sandbox.
async function runBuild(ctx, { stage = imageStage(["api", "web"]), audit = cleanAudit, checks = CHECKS, beforeStoring } = {}) {
  const { builds, sandboxes, call, app } = ctx;
  const started = (await call("start_build", { goal: "Build a savings comparison page", app_id: app.id, repository: "acme/savings-app" })).data;
  assert.ok(started.id, JSON.stringify(started));
  await builds.tick();
  const sbx = (await builds.get(started.id)).sandbox_id;
  sandboxes.sandboxes.get(sbx).state = "ready";
  await builds.tick();
  sandboxes.write(sbx, `${BUILD}/job/result.json`, { readiness: [], preview: { port: 8080 }, push: { branch: "mynt/build-x" } });
  sandboxes.finishAgent(sbx);
  await builds.tick(); // source packaged, verifier requested
  const vid = (await builds.get(started.id)).verify_sandbox_id;
  const verifier = sandboxes.sandboxes.get(vid);
  verifier.state = "ready";
  await builds.tick(); // the source is fetched; then the image stage, or the checks on a Mynt that keeps no images
  if (builds.releasing) {
    assert.equal((await builds.get(started.id)).verify_step, "images");
    for (const [path, bytes] of stage.blobs) sandboxes.blobs.set(path, bytes);
    sandboxes.write(vid, `${V}/images.json`, stage.report);
    verifier.running = false;
    await builds.tick(); // Mynt takes its copy of the image stage's result
    await beforeStoring?.(vid);
    for (let i = 0; i < 20 && (await builds.get(started.id)).verify_step === "storing"; i++) {
      await builds.tick(); // Mynt's server streams each archive into the store
      await settle();
    }
  }
  assert.equal((await builds.get(started.id)).verify_step, "checks");
  verifier.running = false;
  sandboxes.write(vid, `${V}/report.json`, { checks });
  sandboxes.write(vid, `${V}/pipeline.jsonl`, RUNS.map((r) => JSON.stringify(r)).join("\n"));
  await builds.tick(); // signed; the auditor is prompted (or, with no audit, decided)
  if (builds.config.audit.mode === "maxwell") {
    sandboxes.write(vid, `${V}/maxwell.json`, audit);
    sandboxes.finishAgent(vid);
    await builds.tick(); // decided
  }
  return { id: started.id, sbx, vid, verifier, build: (await call("get_build", { build_id: started.id })).data };
}

test("a build's images are built once before the checks, stored under the digests Mynt took, signed with provenance, and released when it is verified", async () => {
  const ctx = await setup();
  const stage = imageStage(["api", "web"]);
  const { id, verifier, build } = await runBuild(ctx, { stage });
  assert.equal(build.status, "succeeded", build.error);

  // The order on the verification machine: the source, then the images on their own, then the checks.
  const ran = verifier.commands.filter((c) => c.includes("verify.sh"));
  assert.match(ran[0], /verify\.sh --fetch '/);
  assert.match(ran[1], new RegExp(`verify\\.sh --images ${SHA} ${2048 * 1024 * 1024}$`), "the image stage runs alone, with the size limit, before any check");
  assert.match(ran[2], new RegExp(`verify\\.sh 'https://files\\.example/\\S+' ${SHA}$`));
  assert.match(ran[3], /verify\.sh --verify-release$/);
  assert.ok(verifier.commands.indexOf(ran[1]) < verifier.commands.findIndex((c) => c.includes("docker ps -aq")), "build containers are removed once the stage has ended");

  // Each archive is in the store under the sha256 of its own bytes, and each SBOM under the build.
  for (const i of stage.report.images) {
    const kept = ctx.imageStore.objects.get(imageKey(i.archive.sha256));
    assert.equal(sha256(kept.bytes), i.archive.sha256, `${i.service}: the key is the digest of what is stored`);
    assert.equal(sha256(ctx.imageStore.objects.get(sbomKey(id, i.name)).bytes), i.sbom.sha256);
  }
  assert.equal(ctx.imageStore.objects.size, 4);

  // The release on record verifies with Mynt's release key, summary included, and names exactly what is stored.
  const release = await getRelease(ctx.db, id);
  assert.deepEqual(verifyRelease(release, key, { released: true }), { ok: true, problems: [], key_id: key.key_id });
  assert.deepEqual(release.images.map((i) => [i.service, i.archive.sha256, i.image_id]), stage.report.images.map((i) => [i.service, i.archive.sha256, i.image_id]));
  assert.deepEqual(release.tool_check, { ok: true, detail: "cosign 2.5.3 verified Mynt's signature on the release manifest and the signed SLSA provenance of 2 image archive(s) with Mynt's published key", tool: "cosign", tool_version: "2.5.3", archives: 2 });
  assert.equal(release.compose.sha256, stage.report.compose.sha256);
  const statement = R.openEnvelope(key, release.provenance);
  assert.equal(statement.predicate.buildDefinition.resolvedDependencies[0].digest.sha256, SHA, "the verified source is a material");
  assert.equal(statement.predicate.runDetails.builder.id, "https://mynt.example.com/.well-known/mynt-release-key.json");
  // The checks in the provenance carry their tools, and the image scan is Mynt's own copy, not the sandbox's file.
  const kept = JSON.parse(Buffer.from(statement.predicate.runDetails.byproducts.find((b) => b.name === "mynt-checks.json").content, "base64").toString());
  assert.deepEqual(kept.checks.find((c) => c.name === "tests"), { name: "tests", status: "pass", detail: "npm test passed", tool: "npm", tool_version: "10.9.2" });
  assert.equal(kept.checks.find((c) => c.name === "image_scan").status, "warn");
  assert.deepEqual(kept.policy, BUILD_POLICY_REF);

  // What the developer sees: the release check among the build's checks, and the images with their digests.
  const row = build.readiness.find((c) => c.name === "release");
  assert.equal(row.status, "pass");
  assert.match(row.detail, new RegExp(`^2 image\\(s\\) built once, stored by the sha256 of their archives \\(api ${stage.report.images[0].archive.sha256.slice(0, 12)}, web ${stage.report.images[1].archive.sha256.slice(0, 12)}\\) and listed in a manifest Mynt signed \\(release key ${key.key_id.slice(0, 12)}\\); signed SLSA provenance v1, Build L2; cosign 2\\.5\\.3 verified`));
  const scan = build.readiness.find((c) => c.name === "image_scan");
  assert.deepEqual([scan.status, scan.detail], ["warn", stage.report.check.detail], "Mynt's copy from before the app's code ran, not the file the checks left");
  assert.deepEqual([build.release.state, build.release.signed, build.release.built_once, build.release.provenance.slsa_build_level], ["released", true, true, 2]);
  assert.equal(build.release.slsa_build_level_3_missing.length, 3);
  assert.deepEqual(build.release.images.map((i) => [i.service, i.signed, i.stored, i.archive_bytes, i.scan.high, i.scan.no_fix_available, i.sbom.components]), stage.report.images.map((i) => [i.service, true, true, i.archive.size, 1, 1, 2]));
  assert.ok(!JSON.stringify(build).includes("images/sha256/") && !JSON.stringify(build).includes("X-Amz"), "no store key or link in a build");

  // The release's own files, for anyone to check without Mynt: they verify with the published key.
  const got = (await ctx.call("get_build_release", { build_id: id, documents: true })).data;
  assert.equal(got.documents.manifest.text, release.manifest);
  assert.ok(verify(null, Buffer.from(got.documents.manifest.text), createPublicKey(got.documents.public_key.pem), Buffer.from(got.documents.manifest.signature, "base64")));
  assert.equal(got.documents.public_key.published_at, "https://mynt.example.com/.well-known/mynt-release-key.pem");
  assert.ok(R.openEnvelope(key, got.documents.provenance.envelope) && R.openEnvelope(key, got.documents.verification_summary.envelope));
  assert.deepEqual(got.documents.sboms.map((s) => [s.service, s.expires_in_seconds]), [["api", 600], ["web", 600]]);
  assert.ok(!("documents" in (await ctx.call("get_build_release", { build_id: id })).data));
  assert.equal((await ctx.call("get_build_release", { build_id: randomUUID() })).isError, true);

  // The timeline says what happened, with the digests.
  const messages = build.timeline.map((e) => e.message);
  for (const m of [/^Building the app's container images once, from the verified source, before any of its code runs/, /^Built 2 image\(s\) once from the verified source; storing each by its digest$/, /^Stored 2 image\(s\) in Mynt's image store, each under the sha256 Mynt took of its archive/, /^Mynt signed the release: a manifest of 2 image archive\(s\) and a SLSA provenance statement \(release key /])
    assert.ok(messages.some((x) => m.test(x)), `${m} in ${messages.join(" | ")}`);
});

test("the auditor's pipeline record gives the release: digests, the signed manifest and provenance, the key, the policy and its written exceptions", async () => {
  const ctx = await setup();
  const stage = imageStage(["api", "web"]);
  const { id, verifier } = await runBuild(ctx, { stage });
  const e = JSON.parse(verifier.files.get(`${AUDIT}/job/pipeline-evidence.json`));
  assert.deepEqual([e.kind, e.build_id, e.source.sha256], ["mynt.pipeline-evidence", id, SHA]);
  // Built once: what hosting does with these images, in place of "rebuilt on the host".
  assert.match(e.deployment, /^Built once\. Mynt's hosting never builds: for each image it mints a link to that one archive/);
  assert.match(e.deployment, /A signature or a digest that doesn't match stops the deploy/);
  assert.ok(!/builds these images again/.test(JSON.stringify(e)));
  const r = e.release;
  assert.equal(r.built_once, true);
  assert.deepEqual(r.images.map((i) => [i.service, i.image_digest, i.archive.sha256, i.archive.path, i.signed, i.sbom.in_signed_manifest]), stage.report.images.map((i) => [i.service, i.image_id, i.archive.sha256, `${V}/release/${i.archive.file}`, true, true]));
  // The signed files are where the record says, in the auditor's sandbox, and verify with the key beside them.
  assert.equal(verifier.files.get(r.manifest.path), r.manifest.text);
  const pub = createPublicKey(verifier.files.get(r.signature.public_key_path));
  assert.ok(verify(null, Buffer.from(r.manifest.text), pub, Buffer.from(verifier.files.get(r.manifest.signature_path), "base64")));
  assert.deepEqual([r.signature.signed, r.signature.algorithm, r.signature.key_id, r.signature.public_key_url], [true, "ed25519", key.key_id, "https://mynt.example.com/.well-known/mynt-release-key.pem"]);
  assert.deepEqual(r.signature.verified_by_mynt, { ok: true, problems: [] });
  assert.deepEqual([r.signature.verified_with.ok, r.signature.verified_with.tool, r.signature.verified_with.tool_version], [true, "cosign", "2.5.3"]);
  assert.match(r.signature.key_held_by, /the local confidential host\); the key never enters a sandbox, and nothing about where it lives is attested$/);
  // The provenance, with the level Mynt claims and what the next one needs.
  assert.deepEqual([r.provenance.predicate_type, r.provenance.signed, r.provenance.slsa_build_level, r.provenance.slsa_build_level_3_missing.length], ["https://slsa.dev/provenance/v1", true, 2, 3]);
  assert.equal(JSON.parse(verifier.files.get(r.provenance.path)).payloadType, "application/vnd.in-toto+json");
  assert.match(r.provenance.transparency_log, /^none/);
  // The policy the gates are held to, by version and hash, and the image scan's rule with its two written exceptions.
  assert.deepEqual([e.policy.name, e.policy.version, e.policy.sha256, e.policy.path], [BUILD_POLICY_REF.name, BUILD_POLICY_REF.version, BUILD_POLICY_REF.sha256, "core/schemas/build-verification-policy.json"]);
  const scan = e.gates.find((g) => g.check === "image_scan");
  assert.deepEqual([scan.result, scan.blocking, scan.min_severity_to_block, scan.tool, scan.tool_version], ["warn", true, "high", "grype", "0.121.3"]);
  assert.deepEqual(scan.exceptions.map((x) => x.id), ["no-fix-available", "publisher-compiled"]);
  assert.match(scan.policy_rule, /^A high or critical vulnerability that this build's Dockerfile can put right fails the build/);
  assert.equal(scan.detail, stage.report.check.detail, "Mynt's own copy of the scan");
  assert.equal(e.gates.find((g) => g.check === "secrets_scan").min_severity_to_block, "low");
  // The release is a gate of its own, already passed when the auditor reads the record.
  const gate = e.gates.at(-1);
  assert.deepEqual([gate.check, gate.gate, gate.result, gate.blocking], ["release", "signed release and provenance", "pass", true]);
  assert.equal(e.pipeline.updates.includes(".github/dependabot.yml"), true);
  // The images' rows are Mynt's copy, each unfixed vulnerability by id.
  assert.deepEqual(e.images.map((i) => i.scan.unfixable), [["CVE-2026-9 high in zlib 1.3 (no fixed version yet)"], ["CVE-2026-9 high in zlib 1.3 (no fixed version yet)"]]);
});

test("an archive that isn't the bytes the image stage reported is refused: nothing is signed, and the build doesn't ship", async () => {
  const ctx = await setup();
  const stage = imageStage(["api", "web"]);
  const { id, build } = await runBuild(ctx, {
    stage,
    // Between the stage's report and Mynt's read, the archive on the machine changed.
    beforeStoring: async () => void ctx.sandboxes.blobs.set(`${V}/release/web.tar.gz`, Buffer.from(stage.blobs.get(`${V}/release/web.tar.gz`)).fill(0x41)),
  });
  assert.equal(build.status, "failed");
  const row = build.readiness.find((c) => c.name === "release");
  assert.equal(row.status, "fail");
  assert.match(row.detail, /^The images couldn't be stored: web: the archive Mynt stored hashes to [0-9a-f]{12}…, not the [0-9a-f]{12}… the image stage reported$/);
  assert.match(build.error, /^Not production-ready: release \(The images couldn't be stored: web: the archive Mynt stored hashes to/);
  const release = await getRelease(ctx.db, id);
  assert.deepEqual([release.stored, release.manifest, release.summary, release.released_at], [false, null, null, null]);
  assert.deepEqual([build.release.state, build.release.signed], ["not_kept", false]);
  assert.ok(!ctx.repos?.prs?.length);
});

test("a build the audit blocks was signed for the auditor to read, but is never released; cosign refusing the release fails it", async () => {
  const ctx = await setup();
  const blocked = await runBuild(ctx, { audit: { ...cleanAudit, counts: { critical: 0, high: 1, medium: 0, low: 0 }, findings: [{ severity: "high", title: "An open proxy", file: "api/src/server.ts" }] } });
  assert.equal(blocked.build.status, "blocked");
  const release = await getRelease(ctx.db, blocked.id);
  assert.ok(release.manifest && release.provenance, "signed when the checks ended");
  assert.deepEqual([release.summary, release.released_at], [null, null], "no verification summary: the build didn't end verified");
  assert.equal(verifyRelease(release, key).ok, true);
  assert.match(verifyRelease(release, key, { released: true }).problems.join(), /no verification summary signed by Mynt/);
  assert.equal(blocked.build.release.state, "signed");

  ctx.sandboxes.cosignRefuses = true;
  const refused = await runBuild(ctx);
  assert.equal(refused.build.status, "failed");
  assert.deepEqual(refused.build.readiness.find((c) => c.name === "release"), { name: "release", status: "fail", detail: "cosign verify-blob refused the manifest's signature" });
});

test("on a Mynt with no image store nothing is kept or signed, the checks run as before, and the record says so", async () => {
  const ctx = await setup();
  ctx.builds.imageStore = () => null;
  assert.equal(ctx.builds.releasing, false);
  const { id, verifier, build } = await runBuild(ctx);
  assert.equal(build.status, "succeeded", build.error);
  assert.ok(!verifier.commands.some((c) => c.includes("--images") || c.includes("--verify-release")));
  assert.ok(!build.readiness.some((c) => c.name === "release"));
  assert.ok(!("release" in build));
  assert.equal(await getRelease(ctx.db, id), null);
  assert.match((await ctx.call("get_build_release", { build_id: id })).data.reason, /^This Mynt has no image store, so it keeps no images: hosting builds each app on its own machine from the verified commit$/);
  const e = JSON.parse(verifier.files.get(`${AUDIT}/job/pipeline-evidence.json`));
  assert.equal(e.release, null);
  assert.equal(e.deployment, null, "the sandbox's image stage wrote no built images here");
  assert.equal(e.policy.sha256, BUILD_POLICY_REF.sha256, "the policy is cited whether or not images are kept");
});

test("retention keeps what is online, what was online before it, each app's newest verified build and recent ones; the rest is removed, and says why", async () => {
  const ctx = await setup({ audit: "none" });
  const { db, imageStore, app, user } = ctx;
  const hosting = await HostingService.open(db, null, null);
  void hosting;
  const NOW = new Date("2026-12-31T00:00:00Z");
  const build = async (status, daysAgo, appId = app.id) => {
    const id = randomUUID();
    const at = new Date(NOW.getTime() - daysAgo * 86400_000).toISOString();
    await db.query("INSERT INTO financial_products.build_runs (id, developer_id, app_id, goal, status, cap_usd, created_at, updated_at, finished_at) VALUES ($1, $2, $3, 'g', $4, 10, $5, $5, $5)", [id, user.id, appId, status, at]);
    if (status !== "queued") await giveRelease(db, imageStore, host, id, { appId, released: status === "succeeded" });
    return id;
  };
  const other = (await ctx.call("create_app", { name: "Other", description: "Another app", audience: "Savers", product_ids: ["fixed-deposit"] })).data.id;
  const online = await build("succeeded", 90);
  const previous = await build("succeeded", 120);
  const older = await build("succeeded", 150);
  const middle = await build("succeeded", 40); // verified, never online, and not the newest any more
  const recent = await build("succeeded", 3); // the app's newest verified build
  const blocked = await build("blocked", 1);
  const lone = await build("succeeded", 200, other); // another app's only verified build, never online
  const tenant = randomUUID();
  await db.query("INSERT INTO financial_products.hosting_tenants (id, developer_id, provider, status) VALUES ($1, $2, 'stand-in', 'running')", [tenant, user.id]);
  await db.query("INSERT INTO financial_products.hosted_apps (app_id, tenant_id, build_id, repository, commit_sha, port, app_key_sealed, status) VALUES ($1, $2, $3, 'acme/savings-app', $4, 9000, 'x', 'running')", [app.id, tenant, online, COMMIT]);
  for (const [b, days] of [[older, 140], [previous, 110], [online, 80]])
    await db.query("INSERT INTO financial_products.hosted_releases (id, app_id, build_id, commit_sha, how, went_online_at) VALUES ($1, $2, $3, $4, 'deploy', $5)", [randomUUID(), app.id, b, COMMIT, new Date(NOW.getTime() - days * 86400_000).toISOString()]);
  // An archive no release names: one from an upload cut off long ago, and one still arriving.
  imageStore.objects.set(imageKey("d".repeat(64)), { bytes: Buffer.from("orphan"), at: new Date(NOW.getTime() - 3 * 86400_000) });
  imageStore.objects.set(imageKey("e".repeat(64)), { bytes: Buffer.from("arriving"), at: new Date(NOW.getTime() - 60_000) });
  const before = imageStore.objects.size;

  const r = await ctx.builds.collectImages(NOW);
  assert.deepEqual(r.releases_collected.sort(), [older, middle, blocked].sort());
  assert.deepEqual([r.kept, r.failed], [4, 0]);
  assert.equal(r.objects_deleted, 3 * 4 + 1, "three builds' archives and SBOMs, and the orphan");
  assert.ok(r.bytes_freed > 0);
  assert.equal(imageStore.objects.size, before - 13);
  const stored = async (id) => {
    const rel = await getRelease(db, id);
    return rel.images.every((i) => imageStore.objects.has(i.archive.key)) && !rel.collected_at;
  };
  for (const [name, id] of Object.entries({ online, previous, recent, lone })) assert.equal(await stored(id), true, `${name} is kept`);
  assert.ok(imageStore.objects.has(imageKey("e".repeat(64))), "an archive a day young is left alone");
  // The record stays, with its signatures; only the bytes went, and it says when and why.
  const gone = await getRelease(db, older);
  assert.deepEqual([gone.collected_at, gone.collected_reason], [NOW.toISOString(), "not online, not the app's newest verified build, and verified more than 14 days before"]);
  assert.ok(gone.manifest && gone.provenance && gone.summary);
  assert.equal((await getRelease(db, blocked)).collected_reason, "its build ended blocked");
  assert.match(verifyRelease(gone, key, { released: true }).problems.join(), /^its images were removed from Mynt's image store on 2026-12-31 \(not online/);
  assert.equal((await ctx.call("get_build_release", { build_id: older })).data.state, "removed");
  // A second round has nothing left to do; a store that can't delete keeps the record truthful and tries again.
  assert.deepEqual((await ctx.builds.collectImages(NOW)).releases_collected, []);
  await db.query("DELETE FROM financial_products.hosted_apps WHERE app_id = $1", [app.id]);
  imageStore.failDelete = true;
  const later = new Date(NOW.getTime() + 30 * 86400_000);
  const failed = await ctx.builds.collectImages(later);
  assert.deepEqual([failed.releases_collected, failed.failed > 0], [[], true]);
  assert.equal(await stored(previous), true);
  imageStore.failDelete = false;
  // Nothing online any more: only the newest verified build of each app outlives its days.
  assert.deepEqual((await ctx.builds.collectImages(later)).releases_collected.sort(), [online, previous].sort());
  assert.equal(await stored(recent), true);
  assert.equal(await stored(lone), true);
});
