import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../dist/server.js";
import { Store } from "../dist/store.js";
import { opsStatus } from "../dist/ops.js";
import { auditClass } from "../dist/audit-classes.js";
import { DEFAULT_FOLDERS, DOCUMENT_TYPES } from "../dist/entity-drive.js";
import { nextDueAfter, SEED_OBLIGATION_TYPES } from "../dist/secretarial.js";
import { CATALOG } from "./helpers.js";

// Legal entities' drives and secretarial calendars: who links an entity to a workspace, who reads and writes its
// drive (members read, the linked workspace's owners and admins write, Mynt admins read all and alone purge, sponsors
// read only shared folders), the upload flow through a stand-in object store (checked on Mynt's side), versions, soft
// delete with its trail, and the secretarial calendar's lifecycle, kept apart from product compliance.

const T = "financial_products";
const PDF = Buffer.from("%PDF-1.7\n% a stand-in document, not a real one\n");
const PNG = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from("not really an image")]);

// A stand-in for the document store: objects in memory; links name the object, the method and how long they last.
function memoryStore() {
  const objects = new Map();
  const deleted = [];
  return {
    kind: "memory",
    objects,
    deleted,
    // What a client does with an upload link: PUT the bytes to it.
    put: (url, body, contentType) => objects.set(new URL(url).pathname.replace(/^\/put\//, ""), { body, contentType }),
    async head(key) {
      const o = objects.get(key);
      return o ? { size: o.body.length, content_type: o.contentType } : null;
    },
    async read(key, max) {
      const o = objects.get(key);
      if (!o) throw new Error("no such object");
      if (o.body.length > max) throw new Error("too large");
      return o.body;
    },
    async downloadUrl(key, ttl, response = {}) {
      return `https://store.invalid/get/${key}?ttl=${ttl}&disposition=${encodeURIComponent(response.disposition ?? "")}`;
    },
    async uploadUrl(key, ttl) {
      return `https://store.invalid/put/${key}?ttl=${ttl}`;
    },
    async delete(key) {
      deleted.push(key);
      objects.delete(key);
    },
  };
}

async function setup({ documents } = {}) {
  const pg = new PGlite();
  const store = await Store.open({ query: (s, p) => pg.query(s, p), exec: (s) => pg.exec(s), close: () => pg.close() }, CATALOG);
  const docs = memoryStore();
  const call = async (client, name, args = {}) => {
    const res = await client.callTool({ name, arguments: args });
    let data;
    try {
      data = JSON.parse(res.content[0].text);
    } catch {
      data = { error: res.content[0].text };
    }
    return { isError: res.isError ?? false, data };
  };
  const as = async (name, roles, entityId = null) => {
    const { user } = await store.createUser(name, roles);
    if (entityId) await store.setUserEntity(user.id, entityId);
    const fresh = await store.getUser(user.id);
    const [c, s] = InMemoryTransport.createLinkedPair();
    await createServer(store, fresh, { entityDocuments: documents === undefined ? () => docs : documents }).connect(s);
    const client = new Client({ name: "entity-drive", version: "0" });
    await client.connect(c);
    return { user: fresh, call: (n, a) => call(client, n, a), tools: async () => (await client.listTools()).tools.map((t) => t.name) };
  };
  const firm = (name) => store.createEntity(null, { name, registration_numbers: {}, regions: ["US"] });
  const workspace = async (name, members) => {
    const id = randomUUID();
    await store.db.query(`INSERT INTO ${T}.workspaces (id, name, created_by) VALUES ($1, $2, $3)`, [id, name, members[0][0].user.id]);
    for (const [who, role] of members) await store.db.query(`INSERT INTO ${T}.workspace_members (workspace_id, user_id, role) VALUES ($1, $2, $3)`, [id, who.user.id, role]);
    return id;
  };

  // Acme Holdings: Olga owns the workspace and belongs to the firm; Mia is a plain member of the workspace and not
  // of the firm; Fay belongs to the firm but not to the workspace; Ada is a Mynt admin; Zed is at another firm.
  const acme = await firm("Acme Holdings Inc");
  const other = await firm("Other Co LLC");
  const olga = await as("Olga", ["developer"], acme.id);
  const mia = await as("Mia", ["developer"]);
  const fay = await as("Fay", ["developer"], acme.id);
  const ada = await as("Ada", ["admin"]);
  const zed = await as("Zed", ["developer"], other.id);
  const ws = await workspace("Acme apps", [
    [olga, "owner"],
    [mia, "member"],
  ]);
  const zws = await workspace("Other apps", [[zed, "owner"]]);
  return { pg, store, docs, as, firm, workspace, acme, other, olga, mia, fay, ada, zed, ws, zws };
}

// Uploads `body` as `name` into `folderId` through the stand-in store, the way the Studio does.
async function upload(t, who, entityId, folderId, name, body, extra = {}) {
  const r = await who.call("request_entity_document_upload", { entity_id: entityId, folder_id: folderId, name, size_bytes: body.length, ...extra });
  assert.equal(r.isError, false, JSON.stringify(r.data));
  t.docs.put(r.data.upload.url, body, r.data.upload.headers["Content-Type"]);
  const done = await who.call("complete_entity_document_upload", { entity_id: entityId, upload_id: r.data.upload_id });
  return { request: r.data, done };
}

const folderOf = async (who, entityId, name) => (await who.call("list_entity_documents", { entity_id: entityId })).data.folders.find((f) => f.name === name);

test("a workspace links the firms it acts for: an owner or admin who is a member of the firm, or a Mynt admin; the drive starts with its default folders", async () => {
  const t = await setup();
  // A plain member can't link, an owner can't link another firm, and nobody outside the workspace links anything.
  assert.match((await t.mia.call("link_workspace_entity", { workspace_id: t.ws, entity_id: t.acme.id })).data.error, /owner or admin/);
  assert.match((await t.olga.call("link_workspace_entity", { workspace_id: t.ws, entity_id: t.other.id })).data.error, /firm you are a member of/);
  assert.match((await t.zed.call("link_workspace_entity", { workspace_id: t.ws, entity_id: t.other.id })).data.error, /owner or admin/);
  // Before linking, Olga's workspace offers her own firm.
  const before = await t.olga.call("list_workspace_entities", { workspace_id: t.ws });
  assert.deepEqual(before.data.entities, []);
  assert.equal(before.data.can_link.own_firm.entity_id, t.acme.id);
  const linked = await t.olga.call("link_workspace_entity", { workspace_id: t.ws, entity_id: t.acme.id });
  assert.equal(linked.data.linked, true);
  assert.equal(linked.data.drive_created, true);
  // The default folders, once.
  const top = await t.olga.call("list_entity_documents", { entity_id: t.acme.id });
  assert.deepEqual(top.data.folders.map((f) => f.name).sort(), DEFAULT_FOLDERS.map((f) => f.name).sort());
  assert.deepEqual(
    DEFAULT_FOLDERS.map((f) => f.name),
    ["Corporate & formation", "Governance (board, minutes, resolutions)", "Statutory registers", "Licences & regulator", "Policies", "Audits", "Other"],
  );
  // A Mynt admin links any firm, to any workspace.
  assert.equal((await t.ada.call("link_workspace_entity", { workspace_id: t.ws, entity_id: t.other.id })).data.linked, true);
  const list = await t.mia.call("list_workspace_entities", { workspace_id: t.ws });
  assert.deepEqual(list.data.entities.map((e) => e.name), ["Acme Holdings Inc", "Other Co LLC"]);
  // Mia, a plain member outside both firms, sees the list but not what is inside.
  assert.deepEqual(list.data.entities.map((e) => [e.can_read, e.can_write, e.drive]), [
    [false, false, null],
    [false, false, null],
  ]);
  const olgaList = await t.olga.call("list_workspace_entities", { workspace_id: t.ws });
  assert.equal(olgaList.data.entities[0].can_write, true);
  assert.equal(olgaList.data.entities[0].drive.folders, 7);
  // Every link is audited, as security.
  const { rows } = await t.store.db.query(`SELECT action FROM ${T}.audit_log WHERE action IN ('link_workspace_entity', 'entity_drive_created') ORDER BY created_at`);
  assert.deepEqual(rows.map((r) => r.action), ["link_workspace_entity", "entity_drive_created", "link_workspace_entity", "entity_drive_created"]);
  assert.equal(auditClass("link_workspace_entity"), "security");
  assert.equal(auditClass("upload_entity_document"), "workspace");
  assert.equal(auditClass("complete_secretarial_obligation"), "workspace");
  // Unlinking: an owner or admin of the workspace; nothing is deleted.
  assert.match((await t.mia.call("unlink_workspace_entity", { workspace_id: t.ws, entity_id: t.other.id })).data.error, /owner or admin/);
  assert.equal((await t.olga.call("unlink_workspace_entity", { workspace_id: t.ws, entity_id: t.other.id })).data.unlinked, true);
  assert.equal((await t.ada.call("list_entity_documents", { entity_id: t.other.id })).data.folders.length, 7);
});

test("who reads and writes a drive: members read, the linked workspace's owners and admins write, Mynt admins read all, nobody else sees it", async () => {
  const t = await setup();
  await t.olga.call("link_workspace_entity", { workspace_id: t.ws, entity_id: t.acme.id });
  const corporate = await folderOf(t.olga, t.acme.id, "Corporate & formation");
  const { done } = await upload(t, t.olga, t.acme.id, corporate.id, "certificate.pdf", PDF, { document_type: "certificate_of_incorporation" });
  assert.equal(done.data.stored, true);
  const fileId = done.data.document.id;

  // Fay (the firm's member, not in the workspace) reads and gets links, but can't change anything.
  assert.equal((await t.fay.call("list_entity_documents", { entity_id: t.acme.id, folder_id: corporate.id })).data.files.length, 1);
  assert.match((await t.fay.call("get_entity_document_link", { entity_id: t.acme.id, file_id: fileId })).data.url, /^https:\/\/store\.invalid\/get\/entities\//);
  assert.match((await t.fay.call("create_entity_folder", { entity_id: t.acme.id, name: "Mine" })).data.error, /owners and admins/);
  assert.match((await t.fay.call("request_entity_document_upload", { entity_id: t.acme.id, folder_id: corporate.id, name: "x.pdf", size_bytes: 10 })).data.error, /owners and admins/);
  // Mia (in the workspace, not in the firm, a plain member) sees nothing of it.
  for (const [tool, args] of [
    ["list_entity_documents", { entity_id: t.acme.id }],
    ["get_entity_document", { entity_id: t.acme.id, file_id: fileId }],
    ["get_entity_document_link", { entity_id: t.acme.id, file_id: fileId }],
    ["get_entity_overview", { entity_id: t.acme.id }],
    ["list_secretarial_obligations", { entity_id: t.acme.id }],
    ["list_entity_drive_activity", { entity_id: t.acme.id }],
  ]) {
    assert.match((await t.mia.call(tool, args)).data.error, /No entity you can see/, `${tool} for Mia`);
    assert.match((await t.zed.call(tool, args)).data.error, /No entity you can see/, `${tool} for Zed`);
  }
  // Ada reads every entity's drive.
  assert.equal((await t.ada.call("get_entity_document", { entity_id: t.acme.id, file_id: fileId })).data.document.name, "certificate.pdf");
  // Across entities: Zed's own firm can't name Acme's file, folder or upload.
  await t.zed.call("link_workspace_entity", { workspace_id: t.zws, entity_id: t.other.id });
  assert.match((await t.zed.call("get_entity_document_link", { entity_id: t.other.id, file_id: fileId })).data.error, /No document/);
  assert.match((await t.zed.call("get_entity_document", { entity_id: t.other.id, file_id: fileId })).data.error, /No document/);
  assert.match((await t.zed.call("move_entity_drive_item", { entity_id: t.other.id, kind: "file", id: fileId, to_folder_id: (await folderOf(t.zed, t.other.id, "Other")).id })).data.error, /No document/);
  assert.match((await t.zed.call("request_entity_document_upload", { entity_id: t.other.id, folder_id: corporate.id, name: "x.pdf", size_bytes: 10 })).data.error, /No folder/);
  // Olga can't move Acme's document into Other Co's folder either.
  assert.match((await t.olga.call("move_entity_drive_item", { entity_id: t.acme.id, kind: "file", id: fileId, to_folder_id: (await folderOf(t.zed, t.other.id, "Other")).id })).data.error, /No folder/);
  // Being removed from the workspace's management ends writing: a demoted owner only reads (as the firm's member).
  await t.store.db.query(`UPDATE ${T}.workspace_members SET role = 'member' WHERE user_id = $1`, [t.olga.user.id]);
  assert.match((await t.olga.call("create_entity_folder", { entity_id: t.acme.id, name: "Later" })).data.error, /owners and admins/);
  assert.equal((await t.olga.call("get_entity_overview", { entity_id: t.acme.id })).data.you.read, true);
});

test("uploading goes through a link to one object, checked on Mynt's side: size, type, digest; a same-named upload adds a version", async () => {
  const t = await setup();
  await t.olga.call("link_workspace_entity", { workspace_id: t.ws, entity_id: t.acme.id });
  const gov = await folderOf(t.olga, t.acme.id, "Governance (board, minutes, resolutions)");
  // Refused before any link is made: a file type the server doesn't take, or over the size limit.
  assert.match((await t.olga.call("request_entity_document_upload", { entity_id: t.acme.id, folder_id: gov.id, name: "run.exe", size_bytes: 10 })).data.error, /takes \.pdf/);
  assert.match((await t.olga.call("request_entity_document_upload", { entity_id: t.acme.id, folder_id: gov.id, name: "big.pdf", size_bytes: 26 * 1024 * 1024 })).data.error, /25 MB/);
  assert.match((await t.olga.call("request_entity_document_upload", { entity_id: t.acme.id, folder_id: gov.id, name: "x.pdf", size_bytes: 5, effective_date: "2026-05-01", expiry_date: "2026-01-01" })).data.error, /before the effective/);

  const first = await upload(t, t.olga, t.acme.id, gov.id, "Minutes 2026-Q1.pdf", PDF, { document_type: "minutes", effective_date: "2026-03-31" });
  assert.equal(first.done.data.stored, true);
  const doc = first.done.data.document;
  assert.deepEqual([doc.version, doc.document_type, doc.effective_date, doc.size_bytes, doc.scan_status, doc.uploaded_by.name], [1, "minutes", "2026-03-31", PDF.length, "not_scanned", "Olga"]);
  // The object key is made from ids, under the entity's prefix.
  const key = first.request.upload.url.replace("https://store.invalid/put/", "").replace(/\?.*$/, "");
  assert.match(key, new RegExp(`^entities/${t.acme.id}/files/${doc.id}/v1-[0-9a-f-]{36}$`));
  assert.match(first.request.upload.url, /ttl=300$/);
  // Completing twice is refused.
  assert.match((await t.olga.call("complete_entity_document_upload", { entity_id: t.acme.id, upload_id: first.request.upload_id })).data.error, /already recorded/);

  // The same name again is version 2; its details carry over unless new ones are given; version 1 is kept.
  const second = await upload(t, t.olga, t.acme.id, gov.id, "minutes 2026-q1.PDF".replace("PDF", "pdf"), Buffer.concat([PDF, Buffer.from("amended")]));
  assert.equal(second.request.version, 2);
  assert.equal(second.request.new_version_of, doc.id);
  assert.equal(second.done.data.document.version, 2);
  assert.equal(second.done.data.document.document_type, "minutes");
  const full = await t.olga.call("get_entity_document", { entity_id: t.acme.id, file_id: doc.id });
  assert.deepEqual(full.data.versions.map((v) => v.version), [2, 1]);
  assert.equal(full.data.versions[1].sha256.length, 64);
  const v1 = await t.olga.call("get_entity_document_link", { entity_id: t.acme.id, file_id: doc.id, version: 1, disposition: "inline" });
  assert.match(v1.data.url, /\/v1-/);
  assert.match(decodeURIComponent(v1.data.url), /inline; filename="Minutes 2026-Q1.pdf"/);
  assert.equal(v1.data.expires_in_seconds, 300);
  assert.equal(new Date(v1.data.expires_at).getTime() > Date.now(), true);
  assert.match((await t.olga.call("get_entity_document_link", { entity_id: t.acme.id, file_id: doc.id })).data.url, /\/v2-/);

  // What arrived doesn't match: another size, or bytes that aren't the file's type. Removed, not recorded, audited.
  const lie = await t.olga.call("request_entity_document_upload", { entity_id: t.acme.id, folder_id: gov.id, name: "resolution.pdf", size_bytes: 999 });
  t.docs.put(lie.data.upload.url, PDF, "application/pdf");
  assert.match((await t.olga.call("complete_entity_document_upload", { entity_id: t.acme.id, upload_id: lie.data.upload_id })).data.error, /not the 999 declared/);
  const fake = await t.olga.call("request_entity_document_upload", { entity_id: t.acme.id, folder_id: gov.id, name: "resolution.pdf", size_bytes: PNG.length });
  t.docs.put(fake.data.upload.url, PNG, "application/pdf");
  assert.match((await t.olga.call("complete_entity_document_upload", { entity_id: t.acme.id, upload_id: fake.data.upload_id })).data.error, /aren't a \.pdf/);
  assert.equal(t.docs.deleted.length, 2);
  const nothing = await t.olga.call("request_entity_document_upload", { entity_id: t.acme.id, folder_id: gov.id, name: "late.pdf", size_bytes: 10 });
  assert.match((await t.olga.call("complete_entity_document_upload", { entity_id: t.acme.id, upload_id: nothing.data.upload_id })).data.error, /Nothing has arrived/);
  assert.equal((await t.olga.call("list_entity_documents", { entity_id: t.acme.id, folder_id: gov.id })).data.files.length, 1);
  const rejected = await t.store.db.query(`SELECT details->>'outcome' AS o FROM ${T}.audit_log WHERE action = 'entity_document_rejected' ORDER BY created_at`);
  assert.deepEqual(rejected.rows.map((r) => r.o), ["size_mismatch", "wrong_type"]);

  // Search across the drive, and filters by type and expiry.
  const pol = await folderOf(t.olga, t.acme.id, "Policies");
  await upload(t, t.olga, t.acme.id, pol.id, "AML policy.pdf", PDF, { document_type: "policy", expiry_date: "2020-01-01" });
  const found = await t.olga.call("list_entity_documents", { entity_id: t.acme.id, query: "policy" });
  assert.deepEqual(found.data.files.map((f) => [f.name, f.path, f.expiry_state]), [["AML policy.pdf", "Policies", "expired"]]);
  assert.deepEqual((await t.olga.call("list_entity_documents", { entity_id: t.acme.id, document_type: "minutes" })).data.files.map((f) => f.name), ["Minutes 2026-Q1.pdf"]);
  assert.deepEqual((await t.olga.call("list_entity_documents", { entity_id: t.acme.id, expiry: "expired" })).data.files.map((f) => f.name), ["AML policy.pdf"]);
  assert.equal((await t.olga.call("get_entity_overview", { entity_id: t.acme.id })).data.drive.expired, 1);
});

test("without a configured store nothing is uploaded, and the answer names what is missing", async () => {
  const t = await setup({ documents: () => null });
  await t.olga.call("link_workspace_entity", { workspace_id: t.ws, entity_id: t.acme.id });
  const f = await folderOf(t.olga, t.acme.id, "Other");
  const r = await t.olga.call("request_entity_document_upload", { entity_id: t.acme.id, folder_id: f.id, name: "a.pdf", size_bytes: 10 });
  assert.match(r.data.error, /aren't stored on this server yet: .*ENTITY_DOCS_BUCKET/);
  const o = await t.olga.call("get_entity_overview", { entity_id: t.acme.id });
  assert.equal(o.data.limits.malware_scan, "not_scanned");
  assert.match(o.data.limits.malware_scan_words, /Not scanned/);
});

test("rename, move, delete with confirmation (soft, restorable, audited) and purge by a Mynt admin only", async () => {
  const t = await setup();
  await t.olga.call("link_workspace_entity", { workspace_id: t.ws, entity_id: t.acme.id });
  const reg = await folderOf(t.olga, t.acme.id, "Statutory registers");
  const sub = (await t.olga.call("create_entity_folder", { entity_id: t.acme.id, parent_id: reg.id, name: "2026" })).data.folder;
  assert.match((await t.olga.call("create_entity_folder", { entity_id: t.acme.id, parent_id: reg.id, name: "2026" })).data.error, /already a folder/);
  assert.match((await t.olga.call("create_entity_folder", { entity_id: t.acme.id, name: "a/b" })).isError ? "slash refused" : "", /refused/);
  const { done } = await upload(t, t.olga, t.acme.id, sub.id, "Directors.pdf", PDF, { document_type: "register_directors_officers" });
  const id = done.data.document.id;
  const crumbs = await t.olga.call("list_entity_documents", { entity_id: t.acme.id, folder_id: sub.id });
  assert.deepEqual(crumbs.data.breadcrumb.map((b) => b.name), ["Statutory registers", "2026"]);
  // Rename keeps the file's type; move stays inside the entity; a folder never goes inside itself.
  assert.match((await t.olga.call("rename_entity_drive_item", { entity_id: t.acme.id, kind: "file", id, name: "Directors.docx" })).data.error, /end in \.pdf/);
  assert.equal((await t.olga.call("rename_entity_drive_item", { entity_id: t.acme.id, kind: "file", id, name: "Register of directors.pdf" })).data.renamed, true);
  assert.match((await t.olga.call("move_entity_drive_item", { entity_id: t.acme.id, kind: "folder", id: reg.id, to_folder_id: sub.id })).data.error, /inside itself/);
  const other = await folderOf(t.olga, t.acme.id, "Other");
  assert.equal((await t.olga.call("move_entity_drive_item", { entity_id: t.acme.id, kind: "file", id, to_folder_id: other.id })).data.moved, true);
  assert.equal((await t.olga.call("move_entity_drive_item", { entity_id: t.acme.id, kind: "file", id, to_folder_id: sub.id })).data.moved, true);
  // Delete needs confirm: true.
  assert.equal((await t.olga.call("delete_entity_drive_item", { entity_id: t.acme.id, kind: "file", id })).isError, true);
  // A Mynt admin can't purge a document that isn't deleted, and nobody else can purge at all.
  assert.match((await t.ada.call("purge_entity_document", { entity_id: t.acme.id, file_id: id, reason: "test", confirm: true })).data.error, /Delete it first/);
  assert.equal((await t.olga.tools()).includes("purge_entity_document"), false);
  assert.equal((await t.ada.tools()).includes("purge_entity_document"), true);
  // Deleting the folder takes its document with it; both come back together.
  const del = await t.olga.call("delete_entity_drive_item", { entity_id: t.acme.id, kind: "folder", id: sub.id, reason: "Filed in the wrong place", confirm: true });
  assert.deepEqual([del.data.folders, del.data.files], [1, 1]);
  assert.equal((await t.olga.call("list_entity_documents", { entity_id: t.acme.id, folder_id: reg.id })).data.folders.length, 0);
  assert.equal((await t.olga.call("list_entity_documents", { entity_id: t.acme.id, folder_id: reg.id, include_deleted: true })).data.folders.length, 1);
  assert.match((await t.fay.call("get_entity_document_link", { entity_id: t.acme.id, file_id: id })).data.error, /No document|deleted/);
  const back = await t.olga.call("restore_entity_drive_item", { entity_id: t.acme.id, kind: "folder", id: sub.id });
  assert.deepEqual([back.data.folders, back.data.files], [1, 1]);
  // Delete the document alone, then purge it: its bytes go, its record stays.
  await t.olga.call("delete_entity_drive_item", { entity_id: t.acme.id, kind: "file", id, confirm: true });
  const purged = await t.ada.call("purge_entity_document", { entity_id: t.acme.id, file_id: id, reason: "Duplicate uploaded by mistake", confirm: true });
  assert.equal(purged.data.purged, true);
  assert.equal(t.docs.objects.size, 0);
  assert.match((await t.ada.call("get_entity_document_link", { entity_id: t.acme.id, file_id: id })).data.error, /purged/);
  assert.match((await t.olga.call("restore_entity_drive_item", { entity_id: t.acme.id, kind: "file", id })).data.error, /purged/);
  // The trail, newest first, every step.
  const trail = await t.fay.call("list_entity_drive_activity", { entity_id: t.acme.id });
  const actions = trail.data.events.map((e) => e.action).reverse();
  for (const a of ["entity_drive_created", "create_entity_folder", "request_entity_document_upload", "upload_entity_document", "rename_entity_document", "move_entity_document", "delete_entity_folder", "restore_entity_folder", "delete_entity_document", "purge_entity_document"])
    assert.ok(actions.includes(a), `${a} is in the trail`);
  const deletion = trail.data.events.find((e) => e.action === "delete_entity_folder");
  assert.equal(deletion.details.reason, "Filed in the wrong place");
  assert.equal(deletion.actor.name, "Olga");
});

test("a sponsor reads only the folders the entity shares with sponsors, and nothing of its calendar; every share is audited", async () => {
  const t = await setup();
  await t.olga.call("link_workspace_entity", { workspace_id: t.ws, entity_id: t.acme.id });
  const bank = await t.firm("Sponsor Bank NA");
  const lena = await t.as("Lena", ["license_provider"], bank.id);
  const stranger = await t.as("Sam", ["license_provider"], t.other.id);
  assert.ok(lena.user.roles.includes("license_provider"));
  const s = await t.store.requestSponsorship(t.olga.user.id, { product_id: "acme-card", component_key: "issuing", builder_entity_id: t.acme.id, provider_entity_id: bank.id, requested_jurisdictions: [], note: null });
  const lic = await folderOf(t.olga, t.acme.id, "Licences & regulator");
  const gov = await folderOf(t.olga, t.acme.id, "Governance (board, minutes, resolutions)");
  const inner = (await t.olga.call("create_entity_folder", { entity_id: t.acme.id, parent_id: lic.id, name: "State licences" })).data.folder;
  const shared = (await upload(t, t.olga, t.acme.id, inner.id, "licence.pdf", PDF, { document_type: "licence_certificate" })).done.data.document;
  const secret = (await upload(t, t.olga, t.acme.id, gov.id, "board minutes.pdf", PDF, { document_type: "minutes" })).done.data.document;
  // Pending sponsorship: nothing. Approved, nothing shared yet: nothing.
  assert.match((await lena.call("list_entity_documents", { entity_id: t.acme.id })).data.error, /No entity you can see/);
  await t.store.decideSponsorship(s.id, { status: "approved", decided_by: lena.user.id, note: null });
  assert.deepEqual((await lena.call("list_entity_documents", { entity_id: t.acme.id })).data.folders, []);
  assert.match((await lena.call("share_entity_folder", { entity_id: t.acme.id, folder_id: lic.id, shared: true })).data.error, /owners and admins/);
  const on = await t.olga.call("share_entity_folder", { entity_id: t.acme.id, folder_id: lic.id, shared: true });
  assert.deepEqual(on.data.sponsors_now, ["Sponsor Bank NA"]);
  // Shared: the folder, what's under it, and links to it; never the rest, never the calendar or the trail.
  assert.deepEqual((await lena.call("list_entity_documents", { entity_id: t.acme.id })).data.folders.map((f) => f.name), ["Licences & regulator"]);
  const innerListing = (await lena.call("list_entity_documents", { entity_id: t.acme.id, folder_id: inner.id })).data;
  assert.deepEqual(innerListing.files.map((f) => f.name), ["licence.pdf"]);
  assert.deepEqual(innerListing.breadcrumb.map((b) => b.name), ["Licences & regulator", "State licences"]);
  // Shared one level down only: the folder above it isn't named to the sponsor, in the path or in a search.
  await t.olga.call("share_entity_folder", { entity_id: t.acme.id, folder_id: lic.id, shared: false });
  await t.olga.call("share_entity_folder", { entity_id: t.acme.id, folder_id: inner.id, shared: true });
  assert.deepEqual((await lena.call("list_entity_documents", { entity_id: t.acme.id, folder_id: inner.id })).data.breadcrumb.map((b) => b.name), ["State licences"]);
  assert.equal((await lena.call("list_entity_documents", { entity_id: t.acme.id, query: "licence" })).data.files[0].path, undefined);
  await t.olga.call("share_entity_folder", { entity_id: t.acme.id, folder_id: inner.id, shared: false });
  await t.olga.call("share_entity_folder", { entity_id: t.acme.id, folder_id: lic.id, shared: true });
  assert.match((await lena.call("get_entity_document_link", { entity_id: t.acme.id, file_id: shared.id })).data.url, /^https:/);
  assert.match((await lena.call("get_entity_document_link", { entity_id: t.acme.id, file_id: secret.id })).data.error, /No document/);
  assert.match((await lena.call("list_entity_documents", { entity_id: t.acme.id, folder_id: gov.id })).data.error, /No folder/);
  assert.deepEqual((await lena.call("list_entity_documents", { entity_id: t.acme.id, query: "pdf" })).data.files.map((f) => f.name), ["licence.pdf"]);
  assert.match((await lena.call("list_secretarial_obligations", { entity_id: t.acme.id })).data.error, /No entity/);
  assert.match((await lena.call("list_entity_drive_activity", { entity_id: t.acme.id })).data.error, /No entity/);
  assert.equal((await lena.call("get_entity_overview", { entity_id: t.acme.id })).data.you.sponsor_only, true);
  assert.equal((await lena.call("get_entity_overview", { entity_id: t.acme.id })).data.members, undefined);
  // A licence provider that sponsors nothing of Acme's sees nothing.
  assert.match((await stranger.call("list_entity_documents", { entity_id: t.acme.id })).data.error, /No entity you can see/);
  // Off again: gone.
  await t.olga.call("share_entity_folder", { entity_id: t.acme.id, folder_id: lic.id, shared: false });
  assert.deepEqual((await lena.call("list_entity_documents", { entity_id: t.acme.id })).data.folders, []);
  const { rows } = await t.store.db.query(`SELECT details->>'shared' AS shared FROM ${T}.audit_log WHERE action = 'share_entity_folder' ORDER BY created_at`);
  assert.deepEqual(rows.map((r) => r.shared), ["true", "false", "true", "false", "true", "false"]);
  const links = await t.store.db.query(`SELECT details->>'as' AS as FROM ${T}.audit_log WHERE action = 'entity_document_link'`);
  assert.deepEqual(links.rows.map((r) => r.as), ["sponsor"]);
});

test("the secretarial calendar: types from Mynt's catalogue, the entity's own facts, status, done with evidence, attention and ops_status", async () => {
  const t = await setup();
  await t.olga.call("link_workspace_entity", { workspace_id: t.ws, entity_id: t.acme.id });
  // The catalogue is generic: no state, statute or deadline in it.
  const types = await t.fay.call("list_secretarial_obligation_types");
  assert.deepEqual(types.data.types.map((x) => x.id), SEED_OBLIGATION_TYPES.map((x) => x.id));
  const seedText = readFileSync(new URL("../schemas/entity-drive/secretarial-obligation-types.json", import.meta.url), "utf8");
  for (const state of ["Delaware", "Nevada", "Wyoming", "California", "New York", "U.S.C.", "CFR"]) assert.ok(!seedText.includes(state), `the seed names no ${state}`);
  assert.ok(!/\$\s?\d|\b(January|February|March|April|May|June|July|August|September|October|November|December)\b|\b\d{1,2}(st|nd|rd|th)\b/.test(seedText), "the seed names no fee or deadline");
  assert.ok(DOCUMENT_TYPES.some((d) => d.id === "certificate_of_incorporation") && DOCUMENT_TYPES.some((d) => d.id === "other"));
  // Admins extend it; others can't.
  assert.equal((await t.olga.tools()).includes("add_secretarial_obligation_type"), false);
  assert.equal((await t.ada.call("add_secretarial_obligation_type", { id: "privacy_notice_review", name: "Review the privacy notice", default_frequency: "annual" })).data.added, true);
  assert.match((await t.ada.call("add_secretarial_obligation_type", { id: "board_meeting", name: "Board", default_frequency: "annual" })).data.error, /seed/);

  const yesterday = new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
  const inTen = new Date(Date.now() + 10 * 86_400_000).toISOString().slice(0, 10);
  const later = new Date(Date.now() + 200 * 86_400_000).toISOString().slice(0, 10);
  // Only the linked workspace's owners and admins add; whoever is responsible must be able to read the entity.
  assert.match((await t.fay.call("add_secretarial_obligation", { entity_id: t.acme.id, type_id: "annual_report_state" })).data.error, /owners and admins/);
  assert.match((await t.olga.call("add_secretarial_obligation", { entity_id: t.acme.id, type_id: "annual_report_state", responsible_user_id: t.mia.user.id })).data.error, /responsible/);
  const annual = (
    await t.olga.call("add_secretarial_obligation", {
      entity_id: t.acme.id,
      type_id: "annual_report_state",
      authority: "State business-filings office (example)",
      jurisdiction: "us-xx",
      due_rule: "As our counsel advised",
      next_due: yesterday,
      responsible_user_id: t.fay.user.id,
    })
  ).data.obligation;
  assert.deepEqual([annual.title, annual.frequency, annual.status, annual.responsible.name], ["Annual report to the state of incorporation", "annual", "overdue", "Fay"]);
  const board = (await t.olga.call("add_secretarial_obligation", { entity_id: t.acme.id, type_id: "board_meeting", next_due: inTen })).data.obligation;
  assert.equal(board.status, "due");
  const once = (await t.olga.call("add_secretarial_obligation", { entity_id: t.acme.id, type_id: "auditor_appointment", frequency: "once", next_due: later })).data.obligation;
  assert.equal(once.status, "upcoming");
  const bo = (await t.olga.call("add_secretarial_obligation", { entity_id: t.acme.id, type_id: "beneficial_ownership_report" })).data.obligation;
  assert.equal(bo.status, "upcoming");
  assert.equal(bo.next_due, null);
  assert.equal((await t.olga.call("update_secretarial_obligation", { entity_id: t.acme.id, obligation_id: bo.id, not_applicable: true })).data.obligation.status, "not_applicable");

  // Overdue shows in the workspace's attention list for those who read the entity, and in ops_status.
  const att = await t.olga.call("get_workspace_attention", { workspace_id: t.ws });
  const kinds = att.data.items.filter((i) => i.kind.startsWith("secretarial")).map((i) => [i.kind, i.severity]);
  assert.deepEqual(kinds.sort(), [["secretarial_due", "medium"], ["secretarial_overdue", "high"]]);
  assert.match(att.data.items.find((i) => i.kind === "secretarial_overdue").href, new RegExp(`/settings/entities/${t.acme.id}\\?tab=secretarial`));
  assert.deepEqual((await t.mia.call("get_workspace_attention", { workspace_id: t.ws })).data.items.filter((i) => i.kind.startsWith("secretarial")), []);
  const ops = await opsStatus(t.store.db, { hours: 24 });
  assert.equal(ops.secretarial.overdue, 1);
  assert.ok(ops.attention.some((a) => a.startsWith("secretarial: 1 secretarial obligation(s) overdue")));

  // Done, with evidence from the entity's drive: the next due date moves on a year past it; the document is linked.
  const corp = await folderOf(t.olga, t.acme.id, "Corporate & formation");
  const filing = (await upload(t, t.olga, t.acme.id, corp.id, "annual report filed.pdf", PDF, { document_type: "annual_report_filing" })).done.data.document;
  await t.zed.call("link_workspace_entity", { workspace_id: t.zws, entity_id: t.other.id });
  const foreign = (await upload(t, t.zed, t.other.id, (await folderOf(t.zed, t.other.id, "Other")).id, "theirs.pdf", PDF)).done.data.document;
  assert.match((await t.olga.call("mark_secretarial_obligation_done", { entity_id: t.acme.id, obligation_id: annual.id, evidence_file_ids: [foreign.id] })).data.error, /Not documents in this entity's drive/);
  const today = new Date().toISOString().slice(0, 10);
  const done = (await t.olga.call("mark_secretarial_obligation_done", { entity_id: t.acme.id, obligation_id: annual.id, done_on: today, evidence_file_ids: [filing.id], note: "Filed" })).data.obligation;
  assert.equal(done.status, "upcoming");
  assert.equal(done.next_due, nextDueAfter("annual", yesterday, today));
  assert.equal(done.last_done.done_on, today);
  assert.deepEqual(done.evidence.map((e) => e.name), ["annual report filed.pdf"]);
  assert.equal((await t.olga.call("get_entity_document", { entity_id: t.acme.id, file_id: filing.id })).data.document.obligation.id, annual.id);
  // A once-only obligation, done, is done.
  assert.equal((await t.olga.call("mark_secretarial_obligation_done", { entity_id: t.acme.id, obligation_id: once.id })).data.obligation.status, "done");
  assert.match((await t.olga.call("mark_secretarial_obligation_done", { entity_id: t.acme.id, obligation_id: bo.id })).data.error, /not applicable/);
  const cal = await t.fay.call("list_secretarial_obligations", { entity_id: t.acme.id });
  assert.deepEqual(cal.data.totals, { upcoming: 1, due: 1, overdue: 0, done: 1, not_applicable: 1 });
  assert.equal((await opsStatus(t.store.db, { hours: 24 })).secretarial.overdue, 0);
  // Retired obligations leave the calendar; their history stays in the trail.
  await t.olga.call("update_secretarial_obligation", { entity_id: t.acme.id, obligation_id: board.id, retire: true });
  assert.equal((await t.fay.call("list_secretarial_obligations", { entity_id: t.acme.id })).data.obligations.length, 3);
  const trail = (await t.fay.call("list_entity_drive_activity", { entity_id: t.acme.id })).data.events.map((e) => e.action);
  for (const a of ["add_secretarial_obligation", "update_secretarial_obligation", "complete_secretarial_obligation"]) assert.ok(trail.includes(a), a);
});

test("next due dates move on by frequency, from the date it was due, past the day it was done; month ends are kept", () => {
  assert.equal(nextDueAfter("annual", "2026-03-01", "2026-02-20"), "2027-03-01");
  assert.equal(nextDueAfter("annual", "2024-03-01", "2026-02-20"), "2026-03-01");
  assert.equal(nextDueAfter("quarterly", "2026-01-31", "2026-01-30"), "2026-04-30");
  assert.equal(nextDueAfter("monthly", null, "2026-01-31"), "2026-02-28");
  assert.equal(nextDueAfter("biennial", "2026-06-30", "2026-06-30"), "2028-06-30");
  assert.equal(nextDueAfter("once", "2026-06-30", "2026-06-01"), null);
  assert.equal(nextDueAfter("as_needed", null, "2026-06-01"), null);
});

test("product compliance is unaffected: the workspace's obligations and licences are the same with a full secretarial calendar, and promotion never reads it", async () => {
  const t = await setup();
  await t.olga.call("link_workspace_entity", { workspace_id: t.ws, entity_id: t.acme.id });
  const before = {
    obligations: (await t.olga.call("get_workspace_obligations", { workspace_id: t.ws })).data,
    licences: (await t.olga.call("list_workspace_licences", { workspace_id: t.ws })).data,
  };
  await t.olga.call("add_secretarial_obligation", { entity_id: t.acme.id, type_id: "annual_report_state", next_due: "2020-01-01" });
  await upload(t, t.olga, t.acme.id, (await folderOf(t.olga, t.acme.id, "Licences & regulator")).id, "licence.pdf", PDF, { document_type: "licence_certificate" });
  assert.deepEqual((await t.olga.call("get_workspace_obligations", { workspace_id: t.ws })).data, before.obligations);
  assert.deepEqual((await t.olga.call("list_workspace_licences", { workspace_id: t.ws })).data, before.licences);
  // The modules that decide product compliance and promotion import nothing of the drive or the calendar.
  for (const f of ["promotions.ts", "workspace-compliance.ts", "regime.ts", "regulatory.ts", "product-stages.ts", "agreement-audits.ts"]) {
    const src = readFileSync(new URL(`../src/${f}`, import.meta.url), "utf8");
    assert.ok(!/secretarial|entity-drive/.test(src), `${f} doesn't read the secretarial calendar or the drive`);
  }
});
