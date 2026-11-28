// Stand-ins for the tests of build-once releases: an image store that keeps objects in memory (the adapter itself is
// tested against an S3 stand-in in image-store.test.js), and a way to give a build a release exactly as Mynt's
// verification leaves one (stored, signed in the confidential host, with a verification summary when it passed).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { finaliseRelease, recordImages, signRelease, storeRelease } from "../dist/build-releases.js";
import { MYNT_VERSION } from "../dist/release.js";

export const sha256 = (v) => createHash("sha256").update(v).digest("hex");

export function memoryImageStore(host = "images.example") {
  const objects = new Map();
  return {
    kind: "memory",
    host,
    objects,
    links: [],
    failDelete: false,
    async put(key, body, size) {
      const chunks = [];
      for await (const c of body) chunks.push(c);
      const bytes = Buffer.concat(chunks);
      if (bytes.length !== size) throw new Error(`stored ${bytes.length} bytes, was promised ${size}`);
      objects.set(key, { bytes, at: new Date() });
    },
    async head(key) {
      return objects.has(key) ? { size: objects.get(key).bytes.length } : null;
    },
    async downloadUrl(key, ttlSeconds) {
      const url = `https://${host}/bucket/${key}?X-Amz-Expires=${ttlSeconds}&X-Amz-Signature=${sha256(key).slice(0, 16)}`;
      this.links.push({ key, ttlSeconds, url });
      return url;
    },
    async delete(key) {
      if (this.failDelete) throw new Error("the store is unreachable");
      objects.delete(key);
    },
    async list(prefix) {
      return [...objects.entries()].filter(([k]) => k.startsWith(prefix)).map(([key, o]) => ({ key, size: o.bytes.length, last_modified: o.at.toISOString() }));
    },
  };
}

const V = "/home/user/mynt-verify";

// What the image stage writes for an app with these services (images.json), and the files it leaves in the sandbox.
export function imageStage(services, { seed = "1", compose = true } = {}) {
  const blobs = new Map();
  const images = services.map((service) => {
    const archive = Buffer.from(`archive of ${service} ${seed}`.repeat(50));
    const sbom = Buffer.from(JSON.stringify({ bomFormat: "CycloneDX", components: [{ name: "musl" }, { name: service }] }));
    blobs.set(`${V}/release/${service}.tar.gz`, archive);
    blobs.set(`${V}/sbom-images/${service}.cdx.json`, sbom);
    return {
      service,
      name: service,
      source: "build",
      dockerfile: `${service}/Dockerfile`,
      base_images: [{ ref: `node:22-alpine@sha256:${"1".repeat(64)}`, pinned: true, final: true }],
      ref: `mynt-verify/${service}:aaaaaaaaaaaa`,
      image_id: `sha256:${sha256(`config of ${service} ${seed}`)}`,
      size_bytes: 180_000_000,
      built_at: "2026-11-28T10:05:00Z",
      build_seconds: 41,
      sbom: { path: `${V}/sbom-images/${service}.cdx.json`, format: "CycloneDX", tool: "syft", tool_version: "1.18.1", sha256: sha256(sbom), components: 2 },
      scan: { at: "2026-11-28T10:06:00Z", tool: "grype", tool_version: "0.121.3", database_built: "2026-11-28T06:20:09Z", critical: 0, high: 1, medium: 0, low: 0, unknown: 0, fixable: {}, blocking: [], unfixable: [`CVE-2026-9 high in zlib 1.3 (no fixed version yet)`], publisher_built: [] },
      archive: { file: `${service}.tar.gz`, path: `${V}/release/${service}.tar.gz`, sha256: sha256(archive), size: archive.length },
    };
  });
  const text = `services:\n${services.map((s) => `  ${s}:\n    build: { context: ., dockerfile: ${s}/Dockerfile }\n    environment:\n      MYNT_API_KEY: \${MYNT_API_KEY:-}\n    labels:\n      mynt.expose: "${s}"\n      mynt.port: "${s === "web" ? 8080 : 3000}"\n`).join("")}`;
  const report = {
    applicable: true,
    built: true,
    exported: true,
    compose_file: compose ? "compose.yaml" : null,
    compose: compose ? { file: "compose.yaml", sha256: sha256(text), text } : null,
    coverage: "every image Mynt's hosting starts, built once from the verified source",
    images,
    skipped: [],
    problems: [],
    check: { status: "warn", detail: `no high or critical vulnerability this build's Dockerfiles can fix (grype 0.121.3); ${services.length} high or critical with no fixed version yet` },
    sbom: { ok: true, detail: services.map((s) => `${s} (2 components)`).join(", "), missing: [] },
    generated_at: "2026-11-28T10:06:30Z",
  };
  return { report, blobs };
}

// A sandbox host that only serves the image stage's files: what storeRelease needs of one.
export function blobSandboxes(blobs) {
  return {
    async downloadUrl(id, path) {
      return `https://files.example/${id}${path}`;
    },
    async exec(id, command) {
      const m = command.match(/stat -c %s '([^']+)'$/);
      const b = m && blobs.get(m[1]);
      return b ? { exitCode: 0, stdout: `${b.length}\n`, stderr: "" } : { exitCode: 1, stdout: "", stderr: "" };
    },
  };
}
// How Mynt's server reads a file out of a sandbox, for the stand-in above.
export const blobFetch = (blobs) => async (url) => {
  const path = new URL(url).pathname.replace(/^\/[^/]+/, "");
  const b = blobs.get(path);
  return b ? new Response(Readable.toWeb(Readable.from([b]))) : new Response("gone", { status: 404 });
};

/**
 * Gives build `buildId` a release as Mynt's verification leaves one: its images stored under the digests Mynt took,
 * the manifest and provenance signed in `host`, and (unless `released` is false) the verification summary of a build
 * that ended verified. Returns the image stage's report.
 */
export async function giveRelease(db, store, host, buildId, { appId = null, sourceSha256 = "a".repeat(64), services = ["api", "web"], seed = buildId, released = true, compose = true } = {}) {
  const { report, blobs } = imageStage(services, { seed, compose });
  await recordImages(db, { build_id: buildId, app_id: appId, source_sha256: sourceSha256, report });
  await storeRelease(db, store, blobSandboxes(blobs), { build_id: buildId, sandbox_id: "sbx", report, max_bytes: 1 << 30, fetch: blobFetch(blobs) });
  await signRelease(db, host, { build_id: buildId, app_id: appId, builder_id: "https://mynt.example/.well-known/mynt-release-key.json", mynt_version: MYNT_VERSION, repository: null, branch: null, checks: [{ name: "tests", status: "pass" }], tools: {}, started_at: new Date().toISOString() });
  if (released) await finaliseRelease(db, host, { build_id: buildId, builder_id: "https://mynt.example/.well-known/mynt-release-key.json", mynt_version: MYNT_VERSION, audit: "passed" });
  return report;
}

// An app's machine, for a release deploy: Mynt's own deploy script is run for real (bash, openssl, sha256sum), with
// its settings exactly as hosting passed them. Only docker (which records what it was asked) and curl (which reads
// the image store's objects for the links Mynt minted) are stand-ins.
export function releaseMachine(store) {
  const root = mkdtempSync(join(tmpdir(), "mynt-machine-"));
  const bin = join(root, "bin");
  for (const d of [bin, join(root, "home"), join(root, "objects")]) mkdirSync(d, { recursive: true });
  writeFileSync(
    join(bin, "docker"),
    `#!/bin/bash
echo "docker $*" >> "$STUB/calls.log"
case "$1 $2" in
  "image inspect") t="\${@: -1}"; f="$STUB/tags/$(echo "$t" | tr '/:' '__')"; [ -f "$f" ] || exit 1; [ "$3" = "-f" ] && cat "$f"; exit 0;;
esac
case "$1" in
  load) echo "Loaded image: loaded/$(basename "$3" .tar.gz.part):x"; exit 0;;
  tag) mkdir -p "$STUB/tags"; echo "sha256:$(echo "$2" | sha256sum | cut -d' ' -f1)" > "$STUB/tags/$(echo "$3" | tr '/:' '__')"; exit 0;;
esac
exit 0
`,
  );
  // curl -fsSL <link> -o <file>: the object the link names, if the store still has it.
  writeFileSync(
    join(bin, "curl"),
    `#!/bin/bash
echo "curl $2" >> "$STUB/calls.log"
key=$(echo "$2" | sed -e 's#^https://[^/]*/bucket/##' -e 's#?.*##' | tr '/' '_')
[ -f "$STUB/objects/$key" ] || exit 22
cp "$STUB/objects/$key" "$4"
`,
  );
  for (const f of ["docker", "curl"]) chmodSync(join(bin, f), 0o755);
  return {
    root,
    runs: [],
    // Runs a deploy job's script with its settings; returns its exit code and what it printed.
    run(env) {
      for (const [key, o] of store.objects) writeFileSync(join(root, "objects", key.replaceAll("/", "_")), o.bytes);
      const before = this.calls().length;
      const out = spawnSync("bash", ["-c", env.JOB_SCRIPT], { env: { ...env, PATH: `${bin}:${process.env.PATH}`, HOME: join(root, "home"), STUB: root } });
      const run = { status: out.status, output: out.stdout.toString() + out.stderr.toString(), calls: this.calls().slice(before) };
      this.runs.push(run);
      return run;
    },
    calls() {
      return existsSync(join(root, "calls.log")) ? readFileSync(join(root, "calls.log"), "utf8").trim().split("\n") : [];
    },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

// Makes a direct-hosting stand-in run each release deploy job on a release machine; `provider.run` answers as it did
// for everything else. `provider.lastJob` is the job's settings; `machine.runs` what each run did.
export function runJobsOn(provider, machine) {
  const run = provider.run.bind(provider);
  let last = null;
  provider.run = async (vmId, command, opts = {}) => {
    if (command.includes("nohup bash")) {
      last = null;
      const started = await run(vmId, command, opts);
      if (opts.env?.RELEASE_MANIFEST === undefined) return started;
      provider.lastJob = opts.env;
      last = machine.run(opts.env);
      return { exitCode: 0, stdout: "started\n", stderr: "" };
    }
    if (last && command.startsWith("cat ") && command.includes(".exit")) return { exitCode: 0, stdout: `${last.status}\n`, stderr: "" };
    if (last && command.startsWith("tail -c 8000")) return { exitCode: 0, stdout: last.output, stderr: "" };
    return run(vmId, command, opts);
  };
  return provider;
}
