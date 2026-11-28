// The release of a starter app, for real (verify-starter.mjs --release, in CI's starter-app job): the images the
// image stage built and exported are stored by digest, signed by Mynt's own release code, checked with the pinned
// cosign exactly as a build's verification checks them, and then loaded and started from their archives by the same
// script an app's machine runs. Real docker, real openssl, real cosign; the only stand-ins are a folder for the image
// store (the adapter is tested against an S3 stand-in in test/image-store.test.js) and a signing key made for this
// run (the local confidential host, keyed by a random MYNT_VAULT_KEY).
//
// It also proves the refusals on the real engine: a changed archive and a changed manifest each stop the deploy
// script before anything is started.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { copyFileSync, createReadStream, createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync, appendFileSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import { PGlite } from "@electric-sql/pglite";

process.env.MYNT_VAULT_KEY ??= randomBytes(32).toString("base64");
const { BUILD_RELEASES_DDL, finaliseRelease, getRelease, recordImages, recordToolCheck, signRelease, storeRelease, verifyRelease } = await import("../../dist/build-releases.js");
const { LocalConfidentialHost } = await import("../../dist/confidential/local.js");
const { checkCompose, composeOverride, releaseCompose } = await import("../../dist/compose.js");
const { DIRECT_DEPLOY_RELEASE, releaseTag } = await import("../../dist/hosting.js");
const { MYNT_VERSION, releaseKey } = await import("../../dist/release.js");
const { VERIFY_TOOLS } = await import("../../dist/verify-script.js");

// A folder as the image store: objects are files named for their keys; a "link" is the file's own address.
function folderStore(dir) {
  mkdirSync(dir, { recursive: true });
  const file = (key) => join(dir, key.replaceAll("/", "_"));
  return {
    kind: "folder",
    host: "localhost",
    file,
    async put(key, body, size) {
      await pipeline(body, createWriteStream(file(key)));
      if (statSync(file(key)).size !== size) throw new Error(`stored ${statSync(file(key)).size} bytes, was promised ${size}`);
    },
    head: async (key) => (existsSync(file(key)) ? { size: statSync(file(key)).size } : null),
    downloadUrl: async (key) => `file://${file(key)}`,
    delete: async (key) => void (existsSync(file(key)) && unlinkSync(file(key))),
    list: async () => readdirSync(dir).map((f) => ({ key: f, size: statSync(join(dir, f)).size, last_modified: null })),
  };
}

const sh = (command, env) => {
  const r = spawnSync("bash", ["-c", command], { env: env ?? process.env });
  return { status: r.status, out: `${r.stdout}${r.stderr}` };
};
const must = (ok, what) => {
  if (!ok) throw new Error(what);
};

export async function releaseStarter({ V, root, sha, images, checks, env }) {
  must(images?.exported === true, `the image stage exported nothing: ${(images?.problems ?? []).join("; ") || "no archives"}`);
  const pg = new PGlite();
  const db = { query: (s, p) => pg.query(s, p), exec: (s) => pg.exec(s) };
  const buildId = randomUUID();
  await db.exec(`CREATE SCHEMA financial_products; CREATE TABLE financial_products.build_runs (id uuid PRIMARY KEY, status text); ${BUILD_RELEASES_DDL}`);
  await db.query("INSERT INTO financial_products.build_runs (id, status) VALUES ($1, 'verifying')", [buildId]);
  const host = new LocalConfidentialHost();
  const key = await releaseKey(host);
  const store = folderStore(join(root, "store"));

  // 1. Stored: Mynt's own code streams each archive out of the "sandbox" (this machine's files) and hashes it.
  const files = {
    downloadUrl: async (_id, path) => `file://${path}`,
    exec: async (_id, command) => {
      const r = sh(command);
      return { exitCode: r.status, stdout: r.out, stderr: "" };
    },
  };
  const readFile = async (url) => new Response(Readable.toWeb(createReadStream(fileURLToPath(url))));
  await recordImages(db, { build_id: buildId, app_id: null, source_sha256: sha, report: images });
  const stored = await storeRelease(db, store, files, { build_id: buildId, sandbox_id: "ci", report: images, max_bytes: 2048 * 1024 * 1024, fetch: readFile });
  for (const i of stored) {
    const onDisk = createHash("sha256").update(readFileSync(store.file(i.archive.key))).digest("hex");
    must(onDisk === i.archive.sha256, `${i.service}: the stored archive isn't the digest on record`);
    console.log(`  stored ${i.service}: image ${i.image_id.slice(0, 19)}, archive sha256 ${i.archive.sha256.slice(0, 12)}, ${(i.archive.size / 1048576).toFixed(1)} MB`);
  }

  // 2. Signed: the manifest and the SLSA provenance, by the release key.
  const signed = await signRelease(db, host, { build_id: buildId, app_id: null, builder_id: "urn:mynt:build-verification", mynt_version: MYNT_VERSION, repository: null, branch: null, checks, tools: { ...VERIFY_TOOLS }, started_at: new Date().toISOString() });
  mkdirSync(join(V, "release"), { recursive: true });
  writeFileSync(join(V, "release/SHA256SUMS"), signed.manifest);
  writeFileSync(join(V, "release/SHA256SUMS.sig"), signed.manifest_signature.signature);
  writeFileSync(join(V, "release/provenance.dsse.json"), JSON.stringify(signed.provenance));
  writeFileSync(join(V, "release/mynt-release-key.pem"), key.pem);
  console.log(`  signed: release key ${key.key_id.slice(0, 12)}, manifest of ${signed.manifest.trim().split("\n").length} files`);

  // 3. Verified with cosign, pinned, as verify.sh does it in a build's verification sandbox.
  const check = spawnSync("bash", [join(V, "verify.sh"), "--verify-release"], { env, stdio: ["ignore", "inherit", "inherit"] });
  const said = JSON.parse(readFileSync(join(V, "release-check.json"), "utf8"));
  console.log(`  cosign: ${said.detail}`);
  must(check.status === 0 && said.ok === true && said.archives === stored.length, `cosign didn't verify the release: ${said.detail}${existsSync(join(V, "release-check.log")) ? `\n${readFileSync(join(V, "release-check.log"), "utf8").slice(-1500)}` : ""}`);
  await recordToolCheck(db, buildId, said);
  await finaliseRelease(db, host, { build_id: buildId, builder_id: "urn:mynt:build-verification", mynt_version: MYNT_VERSION, audit: "none configured: shipped on Mynt's own checks" });
  const release = await getRelease(db, buildId);
  const verdict = verifyRelease(release, key, { released: true });
  must(verdict.ok, `Mynt's own check of the release failed: ${verdict.problems.join("; ")}`);

  // 4. Loaded by digest, by the script an app's machine runs. First the images are removed from this engine, so
  // what starts can only have come from the archives.
  for (const i of images.images) {
    // By id, so every tag of it goes (an earlier step may have built the same image under another name).
    sh(`docker image rm -f '${i.ref}' '${i.image_id}' >/dev/null 2>&1; true`);
    must(sh(`docker image inspect '${i.image_id}' >/dev/null 2>&1`).status !== 0, `${i.service}: the built image is still on this engine, so loading it would prove nothing`);
  }
  const NAME = "mynt-app-c1c1c1c1";
  const plan = checkCompose(release.compose.text);
  must(!plan.errors.length, `the starter's compose file isn't accepted: ${plan.errors.join("; ")}`);
  const ports = Object.fromEntries(plan.exposed.map((e, n) => [e.expose, 9000 + n]));
  const tags = Object.fromEntries(release.images.map((i) => [i.service, releaseTag(i.name, i.archive.sha256)]));
  const compose = releaseCompose(release.compose.text, tags);
  must(!compose.errors.length, `the starter's compose file can't run from a release: ${compose.errors.join("; ")}`);
  mkdirSync(join(root, "home"), { recursive: true });
  const deploy = (over = {}, links = {}) =>
    sh(DIRECT_DEPLOY_RELEASE, {
      PATH: process.env.PATH,
      HOME: join(root, "home"),
      ...(process.env.DOCKER_HOST ? { DOCKER_HOST: process.env.DOCKER_HOST } : {}),
      NAME,
      PORT: "9000",
      RUNTIME: "runc",
      RELEASE_ID: createHash("sha256").update(release.manifest).digest("hex").slice(0, 16),
      RELEASE_MANIFEST: release.manifest,
      RELEASE_SIGNATURE: release.manifest_signature.signature,
      RELEASE_PUBLIC_KEY: key.pem,
      RELEASE_IMAGES: release.images.map((i) => `${i.archive.sha256} ${i.archive.file} ${tags[i.service]} ${links[i.service] ?? `file://${store.file(i.archive.key)}`}`).join("\n"),
      COMPOSE_TEXT: compose.text,
      COMPOSE_OVERRIDE: composeOverride(plan, ports, "runc", false),
      MYNT_API_KEY: "mynt_test_ci",
      MYNT_BASE_URL: "https://mynt.example/v1",
      MYNT_API_BASE: "https://mynt.example/v1",
      MYNT_API_ORIGIN: "https://mynt.example",
      ...over,
    });
  const running = () => sh(`docker compose -p ${NAME} ps -q 2>/dev/null | wc -l`).out.trim();

  // A changed manifest: Mynt's signature no longer verifies, and nothing is fetched.
  const last = release.images.at(-1);
  const forged = deploy({ RELEASE_MANIFEST: release.manifest.replace(last.archive.sha256, "0".repeat(64)) });
  must(forged.status === 41 && /refused: Mynt's signature on the release manifest doesn't verify/.test(forged.out), `a changed manifest wasn't refused (exit ${forged.status}): ${forged.out.slice(-400)}`);
  // A changed archive: fetched, hashed, refused; never loaded, and nothing started.
  const tampered = join(root, "tampered.tar.gz");
  copyFileSync(store.file(last.archive.key), tampered);
  appendFileSync(tampered, "x");
  const swapped = deploy({}, { [last.service]: `file://${tampered}` });
  must(swapped.status === 43 && new RegExp(`refused: ${last.archive.file} hashes to [0-9a-f]{64}, not the ${last.archive.sha256}`).test(swapped.out), `a changed archive wasn't refused (exit ${swapped.status}): ${swapped.out.slice(-400)}`);
  must(running() === "0", "something was started although the release was refused");
  console.log("  refused: a changed manifest (exit 41) and a changed archive (exit 43); nothing was started");

  // The release as signed: verified, loaded, started.
  const went = deploy();
  must(went.status === 0, `the deploy script failed (exit ${went.status}): ${went.out.slice(-1500)}`);
  must(/^verified Mynt's signature on the release manifest$/m.test(went.out), "the script didn't report verifying the signature");
  try {
    for (const i of release.images) {
      const loaded = went.out.match(new RegExp(`^image ${tags[i.service].replace(/[/.]/g, "\\$&")} ${i.archive.sha256} (\\S+)$`, "m"))?.[1];
      must(loaded === i.image_id, `${i.service}: the engine loaded ${loaded}, not the image Mynt verified (${i.image_id})`);
      const runs = sh(`docker inspect -f '{{.Image}}' "$(docker compose -p ${NAME} ps -q ${i.service})"`).out.trim();
      must(runs === i.image_id, `${i.service}: the running container's image is ${runs}, not ${i.image_id}`);
      console.log(`  running ${i.service} from ${tags[i.service]}: image ${runs.slice(0, 19)}, the digest Mynt verified`);
    }
    const web = ports.web ? sh(`curl -fsS http://127.0.0.1:${ports.web}/`) : null;
    must(!web || (web.status === 0 && web.out.includes('<div id="root">')), `the web service doesn't serve: ${web?.out.slice(-300)}`);
    const api = ports.web ? sh(`curl -fsS http://127.0.0.1:${ports.web}/api/healthz`) : null;
    must(!api || (api.status === 0 && api.out.includes('"ok":true')), `the api doesn't answer through the web service: ${api?.out.slice(-300)}`);
  } finally {
    sh(`docker compose -p ${NAME} down -v >/dev/null 2>&1; true`);
  }
  return null;
}
