import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac, randomUUID } from "node:crypto";
import { createServer as createHttpServer } from "node:http";
import { createServer as createTcpServer } from "node:net";
import { PGlite } from "@electric-sql/pglite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../dist/server.js";
import { Store } from "../dist/store.js";
import { documentLinkSeconds, documentMaxBytes, documentStoreFromEnv, documentStoreMissing, keyOfEntity, scanBytes, scannerFromEnv, versionKey } from "../dist/document-store.js";
import { CATALOG } from "./helpers.js";

// Legal entities' documents on S3-compatible object storage, against a stand-in that keeps objects in memory and
// checks every request's AWS Signature Version 4 itself (as test/image-store.test.js does, with its own verifier):
// an upload link stores one object and nothing else, a download link reads one object under the name and type it was
// signed with, both stop working, and a ClamAV daemon stand-in shows how a scan decides what is recorded.
const ACCESS = "test-access-key-id";
const SECRET = "test-secret-access-key-not-real";
const REGION = "test-region-1";
const BUCKET = "mynt-entity-docs-test";
const PDF = Buffer.from("%PDF-1.7\n% a stand-in document, not a real one\n");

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
  let clock = () => new Date();
  const server = createHttpServer((req, res) => {
    const url = new URL(req.url, `http://${req.headers.host}`);
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const deny = (status, code) => res.writeHead(status, { "Content-Type": "application/xml" }).end(`<?xml version="1.0"?><Error><Code>${code}</Code></Error>`);
      const auth = req.headers.authorization;
      let ok = false;
      if (auth) {
        const m = auth.match(/^AWS4-HMAC-SHA256 Credential=([^/]+)\/(\S+), SignedHeaders=(\S+), Signature=([0-9a-f]{64})$/);
        if (!m || m[1] !== ACCESS) return deny(403, "InvalidAccessKeyId");
        const payloadHash = req.headers["x-amz-content-sha256"];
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
        objects.set(key, { body, type: req.headers["content-type"] ?? "binary/octet-stream" });
        return res.writeHead(200).end();
      }
      const o = objects.get(key);
      if (req.method === "DELETE") return void (objects.delete(key), res.writeHead(204).end());
      if (!o) return req.method === "HEAD" ? res.writeHead(404).end() : deny(404, "NoSuchKey");
      const headers = { "Content-Length": o.body.length, "Content-Type": url.searchParams.get("response-content-type") ?? o.type };
      if (url.searchParams.get("response-content-disposition")) headers["Content-Disposition"] = url.searchParams.get("response-content-disposition");
      if (req.method === "HEAD") return res.writeHead(200, headers).end();
      if (req.method === "GET") return res.writeHead(200, headers).end(o.body);
      return deny(405, "MethodNotAllowed");
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const env = {
    IMAGE_STORE_ENDPOINT: `http://127.0.0.1:${server.address().port}`,
    ENTITY_DOCS_BUCKET: BUCKET,
    IMAGE_STORE_REGION: REGION,
    IMAGE_STORE_ACCESS_KEY_ID: ACCESS,
    IMAGE_STORE_SECRET_ACCESS_KEY: SECRET,
  };
  return { objects, env, setClock: (f) => (clock = f), close: () => new Promise((r) => server.close(r)) };
}

// A stand-in ClamAV daemon: answers INSTREAM the way clamd does, finding "something" in bytes holding a marker.
async function clamd() {
  const server = createTcpServer((sock) => {
    let buf = Buffer.alloc(0);
    let header = false;
    const body = [];
    sock.on("data", (c) => {
      buf = Buffer.concat([buf, c]);
      if (!header) {
        const end = buf.indexOf(0);
        if (end < 0) return;
        assert.equal(buf.subarray(0, end).toString(), "zINSTREAM");
        buf = buf.subarray(end + 1);
        header = true;
      }
      while (buf.length >= 4) {
        const n = buf.readUInt32BE(0);
        if (n === 0) {
          const all = Buffer.concat(body);
          sock.end(all.includes(Buffer.from("MALWARE-TEST-MARKER")) ? "stream: Test.Marker FOUND\0" : "stream: OK\0");
          return;
        }
        if (buf.length < 4 + n) return;
        body.push(buf.subarray(4, 4 + n));
        buf = buf.subarray(4 + n);
      }
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { setting: `clamd:127.0.0.1:${server.address().port}`, close: () => new Promise((r) => server.close(r)) };
}

test("the document store needs its own bucket on the image store's storage; limits come from the settings and are bounded", () => {
  assert.equal(documentStoreFromEnv({}), null);
  assert.deepEqual(documentStoreMissing({}), ["IMAGE_STORE_ENDPOINT", "ENTITY_DOCS_BUCKET", "IMAGE_STORE_ACCESS_KEY_ID", "IMAGE_STORE_SECRET_ACCESS_KEY"]);
  assert.deepEqual(documentStoreMissing({ IMAGE_STORE_ENDPOINT: "https://objects.example", IMAGE_STORE_BUCKET: "images", IMAGE_STORE_ACCESS_KEY_ID: ACCESS, IMAGE_STORE_SECRET_ACCESS_KEY: SECRET }), ["ENTITY_DOCS_BUCKET"]);
  assert.equal(documentMaxBytes({}), 25 * 1024 * 1024);
  assert.equal(documentMaxBytes({ ENTITY_DOCS_MAX_MB: "5000" }), 200 * 1024 * 1024);
  assert.equal(documentLinkSeconds({}), 300);
  assert.equal(documentLinkSeconds({ ENTITY_DOCS_LINK_MINUTES: "60" }), 900, "never more than 15 minutes");
  assert.equal(scannerFromEnv({}), null);
  assert.deepEqual(scannerFromEnv({ ENTITY_DOCS_SCANNER: "clamd:/run/clamav/clamd.ctl" }), { kind: "clamd", path: "/run/clamav/clamd.ctl" });
  // Keys are made from ids and checked against the entity's prefix.
  const a = randomUUID();
  const b = randomUUID();
  const key = versionKey(a, randomUUID(), 1, randomUUID());
  assert.equal(keyOfEntity(key, a), true);
  assert.equal(keyOfEntity(key, b), false);
  assert.equal(keyOfEntity(`entities/${a}/../${b}/files/x`, a), false);
});

test("an upload link stores one object for minutes; a download link reads it under its own name, and nothing else", async () => {
  const s = await standIn();
  try {
    const docs = documentStoreFromEnv(s.env);
    const entity = randomUUID();
    const key = versionKey(entity, randomUUID(), 1, randomUUID());
    const other = versionKey(randomUUID(), randomUUID(), 1, randomUUID());
    const put = await docs.uploadUrl(key, 300);
    assert.ok(!put.includes(SECRET));
    assert.equal(new URL(put).searchParams.get("X-Amz-Expires"), "300");
    assert.equal((await fetch(put, { method: "PUT", body: PDF, headers: { "Content-Type": "application/pdf" } })).status, 200);
    assert.deepEqual(await docs.head(key), { size: PDF.length, content_type: "application/pdf" });
    assert.ok((await docs.read(key, 1024)).equals(PDF));
    await assert.rejects(docs.read(key, 4), /larger than allowed/);
    // The upload link doesn't read, doesn't write another key, and expires.
    assert.equal((await fetch(put)).status, 403);
    assert.equal((await fetch(put.replace(key, other), { method: "PUT", body: "x" })).status, 403);
    s.setClock(() => new Date(Date.now() + 10 * 60_000));
    assert.equal((await fetch(put, { method: "PUT", body: "overwritten" })).status, 403);
    s.setClock(() => new Date());
    assert.ok(s.objects.get(key).body.equals(PDF));
    // A download link: the name and type it was signed with; changing them breaks the signature.
    const get = await docs.downloadUrl(key, 300, { disposition: 'attachment; filename="minutes.pdf"', contentType: "application/pdf" });
    const r = await fetch(get);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("content-disposition"), 'attachment; filename="minutes.pdf"');
    assert.ok(Buffer.from(await r.arrayBuffer()).equals(PDF));
    const tampered = new URL(get);
    tampered.searchParams.set("response-content-disposition", 'inline; filename="x.html"');
    assert.equal((await fetch(tampered)).status, 403);
    assert.equal((await fetch(get, { method: "DELETE" })).status, 403);
    s.setClock(() => new Date(Date.now() + 6 * 60_000));
    assert.equal((await fetch(get)).status, 403, "a link past its time is refused");
  } finally {
    await s.close();
  }
});

test("the malware scan: clean, found, unreachable, or no scanner at all (then 'not_scanned', never 'clean')", async () => {
  const c = await clamd();
  try {
    assert.deepEqual(await scanBytes(PDF, {}), { status: "not_scanned", detail: "No malware scanner is set up on this server (ENTITY_DOCS_SCANNER)" });
    assert.deepEqual(await scanBytes(PDF, { ENTITY_DOCS_SCANNER: c.setting }), { status: "clean", detail: null });
    const bad = Buffer.concat([PDF, Buffer.from("MALWARE-TEST-MARKER")]);
    assert.deepEqual(await scanBytes(bad, { ENTITY_DOCS_SCANNER: c.setting }), { status: "infected", detail: "Test.Marker" });
  } finally {
    await c.close();
  }
  const down = await scanBytes(PDF, { ENTITY_DOCS_SCANNER: c.setting });
  assert.equal(down.status, "scan_failed");
});

test("through the tools on real object storage: an upload is checked, scanned and recorded; an infected one is removed and audited", async () => {
  const s = await standIn();
  const c = await clamd();
  Object.assign(process.env, s.env, { ENTITY_DOCS_SCANNER: c.setting, ENTITY_DOCS_LINK_MINUTES: "2" });
  try {
    const pg = new PGlite();
    const store = await Store.open({ query: (q, p) => pg.query(q, p), exec: (q) => pg.exec(q), close: () => pg.close() }, CATALOG);
    const entity = await store.createEntity(null, { name: "Acme Holdings Inc", registration_numbers: {}, regions: ["US"] });
    const { user } = await store.createUser("Olga", ["developer"]);
    await store.setUserEntity(user.id, entity.id);
    const ws = randomUUID();
    await store.db.query(`INSERT INTO financial_products.workspaces (id, name, created_by) VALUES ($1, 'Acme apps', $2)`, [ws, user.id]);
    await store.db.query(`INSERT INTO financial_products.workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'owner')`, [ws, user.id]);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await createServer(store, await store.getUser(user.id)).connect(b);
    const client = new Client({ name: "entity-docs", version: "0" });
    await client.connect(a);
    const call = async (name, args) => JSON.parse((await client.callTool({ name, arguments: args })).content[0].text);
    await call("link_workspace_entity", { workspace_id: ws, entity_id: entity.id });
    const folder = (await call("list_entity_documents", { entity_id: entity.id })).folders.find((f) => f.name === "Audits");

    const clean = await call("request_entity_document_upload", { entity_id: entity.id, folder_id: folder.id, name: "audit report.pdf", size_bytes: PDF.length, document_type: "audit_report" });
    assert.equal(new URL(clean.upload.url).searchParams.get("X-Amz-Expires"), "120");
    assert.equal((await fetch(clean.upload.url, { method: "PUT", body: PDF, headers: clean.upload.headers })).status, 200);
    const stored = await call("complete_entity_document_upload", { entity_id: entity.id, upload_id: clean.upload_id });
    assert.equal(stored.stored, true);
    assert.equal(stored.document.scan_status, "clean");
    const link = await call("get_entity_document_link", { entity_id: entity.id, file_id: stored.document.id, disposition: "inline" });
    const got = await fetch(link.url);
    assert.equal(got.status, 200);
    assert.equal(got.headers.get("content-type"), "application/pdf");
    assert.ok(Buffer.from(await got.arrayBuffer()).equals(PDF));

    const bad = Buffer.concat([PDF, Buffer.from("MALWARE-TEST-MARKER")]);
    const infected = await call("request_entity_document_upload", { entity_id: entity.id, folder_id: folder.id, name: "letter.pdf", size_bytes: bad.length });
    await fetch(infected.upload.url, { method: "PUT", body: bad, headers: infected.upload.headers });
    const refused = await call("complete_entity_document_upload", { entity_id: entity.id, upload_id: infected.upload_id });
    assert.match(refused.error, /malware scan found Test\.Marker/);
    assert.equal(s.objects.size, 1, "the infected object was removed from the bucket");
    const { rows } = await store.db.query(`SELECT details->>'outcome' AS outcome FROM financial_products.audit_log WHERE action = 'entity_document_rejected'`);
    assert.deepEqual(rows.map((r) => r.outcome), ["infected"]);
    assert.deepEqual((await call("list_entity_documents", { entity_id: entity.id, folder_id: folder.id })).files.map((f) => f.name), ["audit report.pdf"]);
  } finally {
    await c.close();
    await s.close();
  }
});
