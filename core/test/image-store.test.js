import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { ObjectStorageImageStore } from "../dist/image-stores/object-storage.js";
import { imageKey, imageStoreFromEnv, imageStoreMissing, sbomKey } from "../dist/image-store.js";

// Mynt's image store adapter against a stand-in for S3-compatible object storage: a local HTTP server that keeps
// objects in memory and checks every request's AWS Signature Version 4 itself, with its own implementation written
// from the specification (not the adapter's code), so a signature the adapter gets wrong is refused here as a real
// service would refuse it.
const ACCESS = "test-access-key-id";
const SECRET = "test-secret-access-key-not-real";
const REGION = "test-region-1";
const BUCKET = "mynt-images-test";

const sha256 = (v) => createHash("sha256").update(v).digest("hex");
const hmac = (k, v) => createHmac("sha256", k).update(v).digest();
const rfc3986 = (s) => encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

function expectedSignature({ method, path, query, headers, signedHeaders, payloadHash, amzDate, scope }) {
  const canonicalQuery = [...query.entries()]
    .filter(([k]) => k !== "X-Amz-Signature")
    .map(([k, v]) => [rfc3986(k), rfc3986(v)])
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${k}=${v}`)
    .join("&");
  const canonicalHeaders = signedHeaders.map((h) => `${h}:${String(headers[h]).trim()}\n`).join("");
  const canonical = [method, path, canonicalQuery, canonicalHeaders, signedHeaders.join(";"), payloadHash].join("\n");
  const [day, region, service] = scope.split("/");
  const key = hmac(hmac(hmac(hmac(`AWS4${SECRET}`, day), region), service), "aws4_request");
  return createHmac("sha256", key).update(["AWS4-HMAC-SHA256", amzDate, scope, sha256(canonical)].join("\n")).digest("hex");
}

async function standIn() {
  const objects = new Map();
  const seen = [];
  let clock = () => new Date();
  const server = createServer((req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const deny = (status, code) => res.writeHead(status, { "Content-Type": "application/xml" }).end(`<?xml version="1.0"?><Error><Code>${code}</Code><Message>owner 0123456789 said no</Message></Error>`);
      seen.push({ method: req.method, path: url.pathname, chunked: req.headers["transfer-encoding"] === "chunked", length: req.headers["content-length"] ?? null });
      // Who is asking: a signed header, or a presigned address.
      const auth = req.headers.authorization;
      let ok = false;
      if (auth) {
        const m = auth.match(/^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\S+), SignedHeaders=(\S+), Signature=([0-9a-f]{64})$/);
        if (!m || m[1] !== ACCESS) return deny(403, "InvalidAccessKeyId");
        const payloadHash = req.headers["x-amz-content-sha256"];
        if (payloadHash !== "UNSIGNED-PAYLOAD" && payloadHash !== sha256(body)) return deny(400, "XAmzContentSHA256Mismatch");
        ok = m[4] === expectedSignature({ method: req.method, path: url.pathname, query: url.searchParams, headers: req.headers, signedHeaders: m[3].split(";"), payloadHash, amzDate: req.headers["x-amz-date"], scope: m[2] });
      } else if (url.searchParams.get("X-Amz-Signature")) {
        const q = url.searchParams;
        const [access, ...scope] = q.get("X-Amz-Credential").split("/");
        if (access !== ACCESS) return deny(403, "InvalidAccessKeyId");
        const d = q.get("X-Amz-Date");
        const signedAt = Date.parse(`${d.slice(0, 4)}-${d.slice(4, 6)}-${d.slice(6, 11)}:${d.slice(11, 13)}:${d.slice(13, 15)}Z`);
        if (clock().getTime() > signedAt + Number(q.get("X-Amz-Expires")) * 1000) return deny(403, "AccessDenied");
        ok = q.get("X-Amz-Signature") === expectedSignature({ method: req.method, path: url.pathname, query: q, headers: req.headers, signedHeaders: q.get("X-Amz-SignedHeaders").split(";"), payloadHash: "UNSIGNED-PAYLOAD", amzDate: d, scope: scope.join("/") });
      }
      if (!ok) return deny(403, "SignatureDoesNotMatch");
      const [, bucket, ...rest] = url.pathname.split("/");
      if (bucket !== BUCKET) return deny(404, "NoSuchBucket");
      const key = decodeURIComponent(rest.join("/"));
      if (req.method === "PUT") {
        if (req.headers["content-length"] === undefined) return deny(411, "MissingContentLength");
        objects.set(key, { body, at: clock() });
        return res.writeHead(200).end();
      }
      if (req.method === "GET" && !key) {
        const prefix = url.searchParams.get("prefix") ?? "";
        const keys = [...objects.keys()].filter((k) => k.startsWith(prefix)).sort();
        // Two to a page, so listing has to follow the continuation token.
        const from = Number(url.searchParams.get("continuation-token") ?? 0);
        const page = keys.slice(from, from + 2);
        const more = from + 2 < keys.length;
        return res.writeHead(200, { "Content-Type": "application/xml" }).end(
          `<?xml version="1.0"?><ListBucketResult><IsTruncated>${more}</IsTruncated>${more ? `<NextContinuationToken>${from + 2}</NextContinuationToken>` : ""}${page
            .map((k) => `<Contents><Key>${k}</Key><LastModified>${objects.get(k).at.toISOString()}</LastModified><Size>${objects.get(k).body.length}</Size></Contents>`)
            .join("")}</ListBucketResult>`,
        );
      }
      const o = objects.get(key);
      if (req.method === "DELETE") return void (objects.delete(key), res.writeHead(204).end());
      if (!o) return req.method === "HEAD" ? res.writeHead(404).end() : deny(404, "NoSuchKey");
      if (req.method === "HEAD") return res.writeHead(200, { "Content-Length": o.body.length }).end();
      if (req.method === "GET") return res.writeHead(200, { "Content-Length": o.body.length }).end(o.body);
      return deny(405, "MethodNotAllowed");
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const endpoint = `http://127.0.0.1:${server.address().port}`;
  const store = (over = {}) => new ObjectStorageImageStore({ endpoint, bucket: BUCKET, region: REGION, accessKeyId: ACCESS, secretAccessKey: SECRET, ...over });
  return { objects, seen, endpoint, store, setClock: (f) => (clock = f), close: () => new Promise((r) => server.close(r)) };
}

test("an archive is stored under its digest with a signed request and its exact length, and read back, listed and deleted", async () => {
  const s = await standIn();
  try {
    const store = s.store();
    const archive = randomBytes(3 * 1024 * 1024 + 17);
    const key = imageKey(sha256(archive));
    assert.match(key, /^images\/sha256\/[0-9a-f]{64}\.tar\.gz$/);
    assert.equal(await store.head(key), null, "nothing there yet");
    // Streamed in pieces, as it arrives from a sandbox: sent with its length, never chunked.
    await store.put(key, Readable.from([archive.subarray(0, 1000), archive.subarray(1000, 2_000_000), archive.subarray(2_000_000)]), archive.length);
    const put = s.seen.find((r) => r.method === "PUT");
    assert.deepEqual([put.chunked, put.length], [false, String(archive.length)]);
    assert.ok(s.objects.get(key).body.equals(archive), "the bytes stored are the bytes sent");
    assert.deepEqual(await store.head(key), { size: archive.length });
    // Listing follows the service's pages.
    for (const name of ["api", "web", "worker"]) await store.put(sbomKey("2b0c6a52-0000-4000-8000-000000000000", name), Readable.from([Buffer.from("{}")]), 2, "application/json");
    assert.deepEqual((await store.list("builds/2b0c6a52-0000-4000-8000-000000000000/")).map((o) => [o.key.split("/").pop(), o.size]), [["api.cdx.json", 2], ["web.cdx.json", 2], ["worker.cdx.json", 2]]);
    assert.equal((await store.list("images/sha256/")).length, 1);
    assert.ok((await store.list("images/sha256/"))[0].last_modified);
    await store.delete(key);
    assert.equal(await store.head(key), null);
    await store.delete(key); // deleting what is already gone isn't an error
    await assert.rejects(store.put(key, Readable.from([]), 0), /needs the object's size/);
    await assert.rejects(store.put("../escape", Readable.from([Buffer.from("x")]), 1), /Not an image store key/);
  } finally {
    await s.close();
  }
});

test("a machine's link reads one object, for minutes, and nothing else: no key travels with it", async () => {
  const s = await standIn();
  try {
    const store = s.store();
    const archive = Buffer.from("an image archive");
    const other = Buffer.from("another app's archive");
    const key = imageKey(sha256(archive));
    const otherKey = imageKey(sha256(other));
    await store.put(key, Readable.from([archive]), archive.length);
    await store.put(otherKey, Readable.from([other]), other.length);
    const url = await store.downloadUrl(key, 20 * 60);
    assert.ok(!url.includes(SECRET), "the secret access key is never in a link");
    assert.equal(new URL(url).searchParams.get("X-Amz-Expires"), "1200");
    assert.equal(new URL(url).host, store.host, "the link is to the host hosting allowlists");
    // No credentials: a plain GET, as curl on an app's machine makes it.
    const got = await fetch(url);
    assert.equal(got.status, 200);
    assert.ok(Buffer.from(await got.arrayBuffer()).equals(archive));
    // The same signature doesn't read another object, write, delete or list.
    assert.equal((await fetch(url.replace(key, otherKey))).status, 403);
    assert.equal((await fetch(url, { method: "PUT", body: "overwritten" })).status, 403);
    assert.equal((await fetch(url, { method: "DELETE" })).status, 403);
    assert.equal((await fetch(url.replace(`/${key}`, ""))).status, 403);
    assert.ok(s.objects.get(key).body.equals(archive), "nothing was changed through the link");
    // It stops working: at most an hour is ever asked for, and a link past its time is refused.
    assert.equal(new URL(await store.downloadUrl(key, 7 * 24 * 3600)).searchParams.get("X-Amz-Expires"), "3600");
    const old = await s.store({ now: () => new Date(Date.now() - 2 * 3600_000) }).downloadUrl(key, 600);
    assert.equal((await fetch(old)).status, 403);
  } finally {
    await s.close();
  }
});

test("a wrong key is refused, and the error says so without repeating the service's answer", async () => {
  const s = await standIn();
  try {
    const wrong = s.store({ secretAccessKey: "not-the-secret-access-key" });
    const err = await wrong.put(imageKey("a".repeat(64)), Readable.from([Buffer.from("x")]), 1).then(
      () => null,
      (e) => e,
    );
    assert.match(err.message, /^The image store refused to store an object: 403 SignatureDoesNotMatch$/);
    assert.ok(!err.message.includes("0123456789"), "the service's own message (which can name the bucket's owner) isn't repeated");
    assert.equal(s.objects.size, 0);
    await assert.rejects(wrong.head(imageKey("a".repeat(64))), /refused to describe an object: 403/);
    await assert.rejects(wrong.list("images/"), /refused to list its objects: 403/);
    assert.throws(() => s.store({ endpoint: "http://images.example" }), /must be an https address/);
    assert.throws(() => s.store({ endpoint: "https://images.example/bucket" }), /without a path/);
    assert.throws(() => s.store({ bucket: "Not_A_Bucket" }), /must be a bucket name/);
  } finally {
    await s.close();
  }
});

test("the image store is set up only when its address, bucket and both keys are; what is missing is named", () => {
  assert.equal(imageStoreFromEnv({}), null);
  assert.deepEqual(imageStoreMissing({}), ["IMAGE_STORE_ENDPOINT", "IMAGE_STORE_BUCKET", "IMAGE_STORE_ACCESS_KEY_ID", "IMAGE_STORE_SECRET_ACCESS_KEY"]);
  const half = { IMAGE_STORE_ENDPOINT: "https://objects.example", IMAGE_STORE_BUCKET: BUCKET };
  assert.equal(imageStoreFromEnv(half), null, "half set up is not set up");
  assert.deepEqual(imageStoreMissing(half), ["IMAGE_STORE_ACCESS_KEY_ID", "IMAGE_STORE_SECRET_ACCESS_KEY"]);
  const store = imageStoreFromEnv({ ...half, IMAGE_STORE_ACCESS_KEY_ID: ACCESS, IMAGE_STORE_SECRET_ACCESS_KEY: SECRET });
  assert.deepEqual([store.kind, store.host], ["object-storage", "objects.example"]);
  // The entity documents' own key and address are theirs alone: they never set up the image store.
  const docsOnly = { ...half, ENTITY_DOCS_ENDPOINT: "https://docs.example", ENTITY_DOCS_ACCESS_KEY_ID: ACCESS, ENTITY_DOCS_SECRET_ACCESS_KEY: SECRET };
  assert.equal(imageStoreFromEnv(docsOnly), null);
  assert.deepEqual(imageStoreMissing(docsOnly), ["IMAGE_STORE_ACCESS_KEY_ID", "IMAGE_STORE_SECRET_ACCESS_KEY"]);
});
