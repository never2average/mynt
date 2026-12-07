import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { createMcpHttpServer } from "../dist/http.js";
import { CUSTOMER_EVENTS_BACKFILL } from "../dist/customer-events-schema.js";
import { customerPseudonym } from "../dist/customer-events.js";
import { customerKey } from "../dist/money-rails.js";
import { planAppRemoval } from "../dist/app-removal.js";
import { publishDefined, setup } from "./v2-helpers.js";

// The customers' audit trail (customer-events.ts): every customer action writes its event in the same transaction, at
// the source; who may read it is scoped (the app's owners and admins by reference, everyone else by pseudonym only);
// it is ordered, paged and filtered; sandbox and live are kept apart. Invented customers only.

process.env.MYNT_VAULT_KEY ??= randomBytes(32).toString("base64");
const ORIGIN = "https://app.example.com";
const T = "financial_products";
const closers = [];
after(() => closers.forEach((c) => c()));

async function world() {
  const ctx = await setup();
  const { store, call, connect } = ctx;
  await publishDefined(ctx, (d) => {
    d.descriptions.documents = { kfs: "https://bank.example.com/rd/kfs.pdf" };
    return d;
  });
  const access = await call(ctx.client, "set_product_access", {
    id: "everyday-rd",
    access_mode: "open",
    build_terms: { permitted_actions: ["display", "deep_link", "initiate_onboarding"], handoff_url: "https://bank.example.com/start" },
  });
  assert.equal(access.isError, false, JSON.stringify(access.data));
  const as = async (name, roles) => {
    const { user } = await store.createUser(name, roles);
    return { user, client: await connect(user) };
  };
  const dev = await as("Dev", ["developer"]);
  const app = (await call(dev.client, "create_app", { name: "Saver", description: "Saving made daily", audience: "Savers", product_ids: ["everyday-rd"] })).data;
  assert.ok(app.id, JSON.stringify(app));
  const key = (await call(dev.client, "create_api_key", { app_id: app.id, environment: "sandbox", label: "test", allowed_origins: [ORIGIN] })).data;
  // A plain member of the app's workspace, an outsider developer with an app of their own, a licence provider that
  // sponsors the product, one that doesn't, and a Mynt admin.
  const member = await as("Mo", ["developer"]);
  await store.db.query(`INSERT INTO ${T}.workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'member')`, [app.workspace_id, member.user.id]);
  const outsider = await as("Olu", ["developer"]);
  const lp = await as("Lena", ["license_provider"]);
  const lpFirm = await store.createEntity(lp.user.id, { name: "Lena Trust", registration_numbers: {}, regions: ["US"] });
  await store.setUserEntity(lp.user.id, lpFirm.id);
  const asked = await store.requestSponsorship(ctx.user.id, { product_id: "everyday-rd", component_key: "deposit", builder_entity_id: ctx.user.entity_id, provider_entity_id: lpFirm.id, requested_jurisdictions: ["us-ny"], note: null });
  await store.decideSponsorship(asked.id, { status: "approved", decided_by: lp.user.id, note: null, licence_ids: [], jurisdictions: ["us-ny"] });
  const lpConn = await as("Lena again", ["license_provider"]);
  await store.setUserEntity(lpConn.user.id, lpFirm.id);
  const otherLp = await as("Otto", ["license_provider"]);
  const otherFirm = await store.createEntity(otherLp.user.id, { name: "Otto Trust", registration_numbers: {}, regions: ["US"] });
  await store.setUserEntity(otherLp.user.id, otherFirm.id);
  const { user: rootUser } = await store.createUser("Root", ["admin"]);
  const root = await connect(rootUser);

  const http = createMcpHttpServer(store, null, {}, { publicUrl: "https://mynt.test" }).listen(0, "127.0.0.1");
  await new Promise((r) => http.once("listening", r));
  closers.push(() => (http.closeAllConnections(), http.close()));
  const base = `http://127.0.0.1:${http.address().port}`;
  const api = async (method, path, secret, body) => {
    const res = await fetch(`${base}${path}`, { method, headers: { Authorization: `Bearer ${secret}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}) }, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, body: text ? JSON.parse(text) : null };
  };
  const ok = async (client, name, args = {}) => {
    const r = await call(client, name, args);
    assert.equal(r.isError, false, `${name}: ${JSON.stringify(r.data)}`);
    return r.data;
  };
  const refused = async (client, name, args, pattern) => {
    const r = await call(client, name, args);
    assert.equal(r.isError, true, `${name} should be refused: ${JSON.stringify(r.data)}`);
    assert.match(JSON.stringify(r.data), pattern);
  };
  return { ...ctx, dev, member, outsider, lp, lpConn, otherLp, root, rootUser, app, key, api, ok, refused };
}

const kinds = (events) => events.map((e) => e.kind);

test("every customer action through the runtime API writes its event, with who did it and the record behind it", async () => {
  const w = await world();
  const { api, key, app, ok } = w;
  const minted = await api("POST", "/v1/client_sessions", key.key, { product_ids: ["everyday-rd"], scopes: ["view_offers", "mandate_setup"], customer_ref: "cust_ada" });
  assert.equal(minted.status, 201, JSON.stringify(minted.body));
  const device = minted.body.client_secret;
  assert.equal((await api("POST", "/v1/client/evidence", device, { product_id: "everyday-rd", type: "disclosure_shown", subject: "kfs" })).status, 201);
  const purpose = (await api("GET", "/v1/client/offers", device)).body.products[0].consent_purposes[0];
  assert.ok(purpose, "the product declares a consent purpose");
  const consent = await api("POST", "/v1/client/evidence", device, { product_id: "everyday-rd", type: "consent_given", subject: purpose });
  assert.equal(consent.status, 201);
  const started = await api("POST", "/v1/client/actions/mandate_setup", device, { product_id: "everyday-rd" });
  // The mandate may need data first; either way, a refused action writes nothing.
  const handoffId = started.status === 201 ? started.body.handoff_id : null;
  assert.equal((await api("POST", "/v1/client/evidence", device, { product_id: "everyday-rd", type: "consent_withdrawn", subject: purpose })).status, 201);
  const erased = await api("DELETE", "/v1/client/fields", device);
  assert.equal(erased.status, 200, JSON.stringify(erased.body));
  // From the app's server: a hand-off, resolved in the sandbox with the app's key, and one the developer resolves.
  const h1 = await api("POST", "/v1/handoffs", key.key, { product_id: "everyday-rd", action: "deep_link", consumer_ref: "cust_ada" });
  assert.equal(h1.status, 201, JSON.stringify(h1.body));
  assert.equal((await api("POST", `/v1/sandbox/handoffs/${h1.body.handoff_id}`, key.key, { outcome: "completed" })).status, 200);
  const h2 = await api("POST", "/v1/handoffs", key.key, { product_id: "everyday-rd", action: "deep_link", consumer_ref: "cust_ada" });
  await ok(w.dev.client, "simulate_handoff", { handoff_id: h2.body.handoff_id, outcome: "failed" });

  const trail = await ok(w.dev.client, "list_customer_activity", { app_id: app.id, customer_ref: "cust_ada", limit: 100 });
  assert.equal(trail.shows_references, true);
  const oldestFirst = [...trail.events].reverse();
  const expected = ["session_started", "disclosure_shown", "consent_given", ...(handoffId ? ["handoff_started"] : []), "consent_withdrawn", "data_erased", "handoff_started", "handoff_completed", "handoff_started", "handoff_failed"];
  assert.deepEqual(kinds(oldestFirst), expected, "in the order they happened");
  for (const e of trail.events) {
    assert.equal(e.environment, "sandbox");
    assert.equal(e.customer.ref, "cust_ada");
    assert.equal(e.customer.id, customerKey(app.id, "cust_ada"), "the ledger's keyed customer key is the pseudonym");
    assert.ok(e.record.id && e.record.type);
    assert.ok(e.at);
  }
  const by = (kind, n = 0) => oldestFirst.filter((e) => e.kind === kind)[n];
  assert.deepEqual([by("session_started").actor.type, by("session_started").actor.id, by("session_started").record], ["app_key", key.id, { type: "client_session", id: minted.body.session_id }]);
  assert.equal(by("session_started").actor.name, "test (sandbox)", "the key's label, for the app's owners");
  assert.deepEqual([by("consent_given").actor.type, by("consent_given").actor.id, by("consent_given").details.subject, by("consent_given").record.id], ["client_session", minted.body.session_id, purpose, consent.body.evidence_id]);
  assert.deepEqual([by("data_erased").actor.type, by("data_erased").details.erased, by("data_erased").details.fields], ["client_session", 0, []], "an erasure is recorded even when nothing was held");
  assert.deepEqual([by("handoff_completed").actor.type, by("handoff_completed").actor.id, by("handoff_completed").record.id], ["app_key", key.id, h1.body.handoff_id]);
  assert.deepEqual([by("handoff_failed", 0).actor.type, by("handoff_failed").actor.id, by("handoff_failed").actor.name], ["developer", w.dev.user.id, "Dev"]);
  if (handoffId) assert.equal(by("handoff_started").actor.type, "client_session", "started from the device");
  assert.equal(by("handoff_started", handoffId ? 1 : 0).actor.type, "app_key", "started from the app's server");
  // Nothing secret or given by the customer: no redirect addresses, no client secret.
  const text = JSON.stringify(trail);
  assert.ok(!text.includes("mcs_test_") && !text.includes("bank.example.com/start") && !text.includes(key.key));

  // The record is evidence: written in the same transaction as the action, and append-only.
  await assert.rejects(w.store.db.query(`UPDATE ${T}.customer_events SET kind = 'x'`), /append-only/);
  await w.store.createHandoff({ id: randomUUID(), app_id: app.id, key_id: key.id, product_id: "everyday-rd", action: "deep_link", consumer_ref: "cust_live", sandbox: false, redirect_url: "https://x.example" });
  await assert.rejects(w.store.db.query(`DELETE FROM ${T}.customer_events WHERE NOT sandbox`), /append-only/, "a live row is never deleted");
  await assert.rejects(w.store.db.query(`TRUNCATE ${T}.customer_events`), /append-only/);
  const tx = w.store.db;
  await tx.exec("BEGIN");
  await w.store.createHandoff({ id: randomUUID(), app_id: app.id, key_id: key.id, product_id: "everyday-rd", action: "deep_link", consumer_ref: "cust_rolled_back", sandbox: true, redirect_url: "https://x.example" });
  await tx.exec("ROLLBACK");
  assert.equal((await w.store.db.query(`SELECT count(*)::int AS n FROM ${T}.customer_events WHERE customer_ref = 'cust_rolled_back'`)).rows[0].n, 0, "an action rolled back leaves no event");
});

test("vault writes, vendors' services and their results, identity checks, ramp links, money and enrolments write events at the source", async () => {
  const w = await world();
  const { store, app, key, ok } = w;
  const minted = await w.api("POST", "/v1/client_sessions", key.key, { product_ids: ["everyday-rd"], customer_ref: "cust_bo" });
  const session = minted.body.session_id;
  // Stand-ins for what the vendor and ramp flows write (vendors.ts, ramp-adapters, money-rails.ts), straight to the tables.
  await store.putVaultField({ app_id: app.id, customer_ref: "cust_bo", sandbox: true, field: "full_name", sealed: "sealed", source: "typed", by: `client_session:${session}` });
  await store.putVaultField({ app_id: app.id, customer_ref: "cust_bo", sandbox: true, field: "full_name", sealed: "sealed-2", source: "typed", by: `client_session:${session}` });
  await store.db.query(`UPDATE ${T}.customer_vault SET sealed = 'resealed' WHERE customer_ref = 'cust_bo'`); // a key rotation: no event
  const vendorFirm = await store.createEntity(null, { name: "IdCo", registration_numbers: {}, regions: ["US"] });
  // A stand-in subscription: the vendor's offering and subscription records aren't what's under test here.
  await store.db.exec(`ALTER TABLE ${T}.vendor_action_runs DROP CONSTRAINT IF EXISTS vendor_action_runs_subscription_id_fkey`);
  const subId = randomUUID();
  {
    const run = randomUUID();
    const requestId = randomUUID();
    const movement = randomUUID();
    await store.db.query(
      `INSERT INTO ${T}.money_movements (id, idempotency_key, product_id, app_id, action, direction, amount_cents, customer_key, status, subscription_id, request_id, sandbox) VALUES ($1, $2, 'everyday-rd', $3, 'transfer', 'on_ramp', 2500, $4, 'requested', $5, $6, true)`,
      [movement, `run:${run}`, app.id, customerKey(app.id, "cust_bo"), subId, requestId],
    );
    await store.db.query(
      `INSERT INTO ${T}.vendor_action_runs (id, request_id, subscription_id, entity_id, app_id, session_id, product_id, action, service_type, customer_ref, sandbox, status) VALUES ($1, $2, $3, $4, $5, $6, 'everyday-rd', 'transfer', 'ramp_transfer', 'cust_bo', true, 'calling')`,
      [run, requestId, subId, vendorFirm.id, app.id, session],
    );
    await store.db.query(`UPDATE ${T}.vendor_action_runs SET status = 'completed', completed_at = now() WHERE id = $1`, [run]);
    await store.db.query(`UPDATE ${T}.money_movements SET status = 'submitted' WHERE id = $1`, [movement]);
    await store.db.query(`UPDATE ${T}.money_movements SET status = 'settled', settled_amount_cents = 2500 WHERE id = $1`, [movement]);
    const trail = await ok(w.dev.client, "list_customer_activity", { app_id: app.id, customer_ref: "cust_bo", categories: ["service", "money"] });
    assert.deepEqual(kinds([...trail.events].reverse()), ["service_requested", "money_requested", "service_completed", "money_submitted", "money_settled"]);
    const settled = trail.events.find((e) => e.kind === "money_settled");
    assert.deepEqual([settled.actor.type, settled.details.amount_cents, settled.details.direction, settled.record.id], ["partner", 2500, "on_ramp", movement]);
    assert.equal(trail.events.find((e) => e.kind === "service_completed").actor.name, "IdCo", "the vendor firm, by name");
    const detail = await ok(w.dev.client, "get_customer", { app_id: app.id, customer_ref: "cust_bo" });
    assert.deepEqual(detail.money.map((m) => [m.id, m.status, m.amount_cents]), [[movement, "settled", 2500]]);
    assert.deepEqual(detail.services.map((s) => [s.id, s.status]), [[run, "completed"]]);
  }
  const data = await ok(w.dev.client, "list_customer_activity", { app_id: app.id, customer_ref: "cust_bo", categories: ["data"] });
  assert.deepEqual(
    data.events.map((e) => [e.kind, e.details.field, e.details.source, e.actor.type]),
    [
      ["data_stored", "full_name", "typed", "client_session"],
      ["data_stored", "full_name", "typed", "client_session"],
    ],
    "each write, never the value, and not a re-seal",
  );
  assert.ok(!JSON.stringify(data).includes("sealed"));

  // A consumer's own enrolment: the product's firm sees it by pseudonym.
  const { user: consumer } = await store.createUser("Cy", ["consumer"]);
  const enrolment = await store.createEnrollment(consumer.id, "everyday-rd", 1000);
  await store.cancelEnrollment(enrolment.id);
  const product = await ok(w.client, "list_customer_activity", { product_id: "everyday-rd", categories: ["enrolment"] });
  assert.deepEqual(kinds([...product.events].reverse()), ["enrolled", "enrollment_cancelled"]);
  assert.equal(product.events[0].customer.kind, "consumer");
  assert.equal(product.events[0].customer.ref, undefined);
  assert.equal(product.events[0].actor.id, null, "the consumer isn't named");
  assert.ok(!JSON.stringify(product).includes(consumer.id));
});

test("who sees whose customers: the app's owners by reference; its sponsor and the product's firm by pseudonym; nobody else, Mynt admins included", async () => {
  const w = await world();
  const { api, key, app, ok, refused } = w;
  for (const ref of ["cust_1", "cust_2", "cust_3"]) await api("POST", "/v1/client_sessions", key.key, { product_ids: ["everyday-rd"], customer_ref: ref });
  // Another workspace's app, on the same product: none of its customers leak into this app's.
  const otherApp = (await w.call(w.outsider.client, "create_app", { name: "Other", description: "Elsewhere", audience: "Savers", product_ids: ["everyday-rd"] })).data;
  const otherKey = (await w.call(w.outsider.client, "create_api_key", { app_id: otherApp.id, environment: "sandbox", label: "other" })).data;
  await api("POST", "/v1/client_sessions", otherKey.key, { product_ids: ["everyday-rd"], customer_ref: "cust_elsewhere" });

  const owner = await ok(w.dev.client, "list_customers", { app_id: app.id });
  assert.deepEqual(owner.customers.map((c) => c.ref).sort(), ["cust_1", "cust_2", "cust_3"]);
  assert.equal(owner.shows_references, true);
  await refused(w.member.client, "list_customers", { app_id: app.id }, /owners and admins/);
  await refused(w.outsider.client, "list_customers", { app_id: app.id }, /No app/);
  await refused(w.outsider.client, "list_customer_activity", { app_id: app.id }, /No app/);
  await refused(w.otherLp.client, "list_customers", { product_id: "everyday-rd" }, /No product/);
  await refused(w.otherLp.client, "list_customers", {}, /Name the app/);

  // The sponsor and the product's own firm: pseudonyms only, never the reference, here or in the trail. (Mynt admins
  // used to be here, reading any app's customers and every customer with neither app_id nor product_id; they have no
  // access to end customers' data now: see the next test.)
  for (const [who, args] of [
    [w.lpConn.client, { product_id: "everyday-rd" }],
    [w.client, { product_id: "everyday-rd" }], // the product's own firm
  ]) {
    const list = await ok(who, "list_customers", args);
    assert.equal(list.shows_references, false);
    assert.ok(list.customers.length >= 3);
    assert.ok(list.customers.every((c) => !("ref" in c) && /^[0-9a-f]{40}$/.test(c.id)));
    const trail = await ok(who, "list_customer_activity", args);
    const text = JSON.stringify([list, trail]);
    for (const ref of ["cust_1", "cust_2", "cust_3", "cust_elsewhere"]) assert.ok(!text.includes(ref), `${ref} isn't shown`);
    await refused(who, "list_customer_activity", { ...args, customer_ref: "cust_1" }, /owners and admins/);
  }
  // The sponsor sees the product's customers across apps.
  assert.equal((await ok(w.lpConn.client, "list_customers", { product_id: "everyday-rd" })).customers.length, 4);
  // A pseudonym opens the same customer for whoever may see them.
  const pseudo = customerPseudonym(app.id, "cust_2");
  const one = await ok(w.lpConn.client, "get_customer", { product_id: "everyday-rd", customer: pseudo });
  assert.equal(one.customer.id, pseudo);
  assert.equal(one.events, 1);
  assert.equal((await ok(w.dev.client, "get_customer", { app_id: app.id, customer: pseudo })).customer.ref, "cust_2");
  await refused(w.dev.client, "get_customer", { app_id: app.id, customer: customerPseudonym(otherApp.id, "cust_elsewhere") }, /No such customer/);
  // A sponsor reading by app sees only its sponsored products' events there.
  assert.equal((await ok(w.lpConn.client, "list_customers", { app_id: app.id })).customers.length, 3);
  await refused(w.otherLp.client, "list_customers", { app_id: app.id }, /No app/);
});

test("the trail is newest first, paged without gaps or repeats, and filters by kind, actor, environment, customer and dates", async () => {
  const w = await world();
  const { api, key, app, ok, store } = w;
  for (let i = 0; i < 7; i++) await api("POST", "/v1/client_sessions", key.key, { product_ids: ["everyday-rd"], customer_ref: `cust_${i % 3}` });
  // Live rows (stand-ins: a live hand-off for the same customer reference) are kept apart from sandbox ones.
  for (let i = 0; i < 2; i++)
    await store.createHandoff({ id: randomUUID(), app_id: app.id, key_id: key.id, product_id: "everyday-rd", action: "deep_link", consumer_ref: "cust_0", sandbox: false, redirect_url: "https://bank.example.com/start" });
  const all = [];
  let cursor;
  do {
    const page = await ok(w.dev.client, "list_customer_activity", { app_id: app.id, limit: 3, ...(cursor ? { cursor } : {}) });
    assert.ok(page.events.length <= 3);
    all.push(...page.events);
    cursor = page.next_cursor;
  } while (cursor);
  assert.equal(all.length, 9);
  assert.equal(new Set(all.map((e) => e.id)).size, 9, "no repeats");
  for (let i = 1; i < all.length; i++) assert.ok(all[i - 1].at >= all[i].at, "newest first");
  const live = await ok(w.dev.client, "list_customer_activity", { app_id: app.id, environment: "live" });
  assert.deepEqual([live.events.length, [...new Set(live.events.map((e) => e.environment))]], [2, ["live"]]);
  assert.equal((await ok(w.dev.client, "list_customer_activity", { app_id: app.id, environment: "sandbox" })).events.length, 7);
  assert.equal((await ok(w.dev.client, "list_customer_activity", { app_id: app.id, kinds: ["handoff_started"] })).events.length, 2);
  assert.equal((await ok(w.dev.client, "list_customer_activity", { app_id: app.id, categories: ["session"] })).events.length, 7);
  assert.equal((await ok(w.dev.client, "list_customer_activity", { app_id: app.id, actor_types: ["client_session"] })).events.length, 0);
  assert.equal((await ok(w.dev.client, "list_customer_activity", { app_id: app.id, customer_ref: "cust_0" })).events.length, 5);
  assert.equal((await ok(w.dev.client, "list_customer_activity", { app_id: app.id, customer_ref: "cust_0", environment: "sandbox" })).events.length, 3);
  assert.equal((await ok(w.dev.client, "list_customer_activity", { app_id: app.id, from: "2001-01-01", to: "2001-02-01" })).events.length, 0);
  assert.equal((await ok(w.dev.client, "list_customer_activity", { app_id: app.id, from: new Date(Date.now() - 3_600_000).toISOString() })).events.length, 9);
  await w.refused(w.dev.client, "list_customer_activity", { app_id: app.id, cursor: "not-a-cursor" }, /cursor/);
  // The list: one row per customer, newest activity first, with its environments, and paged.
  const customers = await ok(w.dev.client, "list_customers", { app_id: app.id, limit: 2 });
  assert.equal(customers.total, 3);
  assert.equal(customers.customers.length, 2);
  assert.ok(customers.next_cursor);
  const rest = await ok(w.dev.client, "list_customers", { app_id: app.id, limit: 2, cursor: customers.next_cursor });
  assert.equal(rest.customers.length, 1);
  const c0 = [...customers.customers, ...rest.customers].find((c) => c.ref === "cust_0");
  assert.deepEqual([c0.environments, c0.sessions, c0.handoffs], [["live", "sandbox"], 3, 2]);
  assert.deepEqual((await ok(w.dev.client, "list_customers", { app_id: app.id, environment: "live" })).customers.map((c) => c.ref), ["cust_0"]);
  assert.deepEqual((await ok(w.dev.client, "list_customers", { app_id: app.id, q: "ust_2" })).customers.map((c) => c.ref), ["cust_2"]);
  const byPseudonym = customerPseudonym(app.id, "cust_1").slice(0, 10);
  assert.deepEqual((await ok(w.lpConn.client, "list_customers", { app_id: app.id, q: byPseudonym })).customers.map((c) => c.id), [customerPseudonym(app.id, "cust_1")]);
});

test("Mynt admins have no access to end customers' data: an admin who isn't a party is refused by app, by product and with neither", async () => {
  const w = await world();
  const { api, key, app, ok, refused, store } = w;
  for (const ref of ["cust_1", "cust_2"]) await api("POST", "/v1/client_sessions", key.key, { product_ids: ["everyday-rd"], customer_ref: ref });
  await store.createHandoff({ id: randomUUID(), app_id: app.id, key_id: key.id, product_id: "everyday-rd", action: "deep_link", consumer_ref: "cust_1", sandbox: false, redirect_url: "https://x.example" });
  const pseudo = customerPseudonym(app.id, "cust_1");
  assert.ok((await ok(w.lpConn.client, "list_customers", { product_id: "everyday-rd" })).customers.length >= 2, "the customers are there for those who may read them");
  // An admin placed at the sponsoring firm holds the licence-provider role only by implication of being an admin: that
  // reads no sponsor's customers either.
  const { user: atFirm } = await store.createUser("Ari", ["admin"]);
  await store.setUserEntity(atFirm.id, (await store.getUser(w.lpConn.user.id)).entity_id);
  for (const admin of [w.root, await w.connect(atFirm)]) {
    for (const [args, why] of [
      [{ app_id: app.id }, /No app/],
      [{ product_id: "everyday-rd" }, /No product/],
      [{}, /Name the app/],
    ]) {
      await refused(admin, "list_customers", args, why);
      await refused(admin, "list_customer_activity", args, why);
      await refused(admin, "list_customer_activity", { ...args, customer: pseudo }, why);
      await refused(admin, "get_customer", { ...args, customer: pseudo }, why);
      await refused(admin, "get_customer", { ...args, customer_ref: "cust_1" }, why);
    }
    await refused(admin, "list_customers", { app_id: app.id, product_id: "everyday-rd" }, /No app/);
  }
  // The tools say so.
  const tools = (await w.root.listTools()).tools.filter((t) => ["list_customers", "list_customer_activity", "get_customer"].includes(t.name));
  assert.equal(tools.length, 3);
  for (const t of tools) {
    assert.match(t.description, /Mynt admins have no access to end customers' data/);
    assert.doesNotMatch(t.description, /Mynt admins across all|admin sees every/);
  }
});

test("an admin who also owns an app's workspace sees that app's customers exactly as an owner does, and nothing more", async () => {
  const w = await world();
  const { api, key, app, ok, refused, store } = w;
  await api("POST", "/v1/client_sessions", key.key, { product_ids: ["everyday-rd"], customer_ref: "cust_theirs" });
  const { user: adminOwner } = await store.createUser("Ama", ["admin"]);
  const admin = await w.connect(adminOwner);
  const own = await ok(admin, "create_app", { name: "Ama's app", description: "An admin's own app", audience: "Savers", product_ids: ["everyday-rd"] });
  assert.ok(own.id, JSON.stringify(own));
  const ownKey = await ok(admin, "create_api_key", { app_id: own.id, environment: "sandbox", label: "own" });
  for (const ref of ["cust_a", "cust_b"]) await api("POST", "/v1/client_sessions", ownKey.key, { product_ids: ["everyday-rd"], customer_ref: ref });
  const h = await api("POST", "/v1/handoffs", ownKey.key, { product_id: "everyday-rd", action: "deep_link", consumer_ref: "cust_a" });
  await ok(admin, "simulate_handoff", { handoff_id: h.body.handoff_id, outcome: "failed" });

  // The same reads a developer who owns an app gets: references, people named, and only its own app's customers.
  const list = await ok(admin, "list_customers", { app_id: own.id });
  assert.equal(list.shows_references, true);
  assert.deepEqual(list.customers.map((c) => c.ref).sort(), ["cust_a", "cust_b"]);
  const trail = await ok(admin, "list_customer_activity", { app_id: own.id });
  assert.ok(!JSON.stringify(trail).includes("cust_theirs"));
  assert.equal(trail.events.find((e) => e.kind === "handoff_failed").actor.name, "Ama", "people are named to the app's owners");
  assert.equal((await ok(admin, "get_customer", { app_id: own.id, customer_ref: "cust_b" })).customer.ref, "cust_b");
  const devView = await ok(w.dev.client, "list_customers", { app_id: app.id });
  assert.deepEqual(Object.keys(list).sort(), Object.keys(devView).sort(), "the same answer a developer owner gets");
  assert.deepEqual(Object.keys(list.customers[0]).sort(), Object.keys(devView.customers[0]).sort());

  // Nothing beyond its own app: not another workspace's app, not the product (it isn't the product's firm), not every customer.
  await refused(admin, "list_customers", { app_id: app.id }, /No app/);
  await refused(admin, "get_customer", { app_id: app.id, customer: customerPseudonym(app.id, "cust_theirs") }, /No app/);
  await refused(admin, "list_customers", { product_id: "everyday-rd" }, /No product/);
  await refused(admin, "list_customer_activity", {}, /Name the app/);
  // The sponsor sees the admin's app's customers by pseudonym only, as any app's.
  const sponsor = await ok(w.lpConn.client, "list_customers", { app_id: own.id });
  assert.equal(sponsor.shows_references, false);
  assert.ok(!JSON.stringify(sponsor).includes("cust_a"));
});

test("rows from before the trail are backfilled once, from their records, with the actor marked unrecorded", async () => {
  const w = await world();
  const { store, app, key, ok } = w;
  // A hand-off and its resolution written as an older Mynt did (no trail): the triggers off, then the backfill again.
  await store.db.exec(`ALTER TABLE ${T}.handoffs DISABLE TRIGGER customer_events_handoff`);
  const id = randomUUID();
  await store.db.query(`INSERT INTO ${T}.handoffs (id, app_id, key_id, product_id, action, consumer_ref, sandbox, status, redirect_url, resolved_at) VALUES ($1, $2, $3, 'everyday-rd', 'deep_link', 'cust_old', true, 'completed', 'https://x.example', now())`, [id, app.id, key.id]);
  await store.db.exec(`ALTER TABLE ${T}.handoffs ENABLE TRIGGER customer_events_handoff`);
  await store.db.exec(CUSTOMER_EVENTS_BACKFILL);
  assert.equal((await ok(w.dev.client, "list_customer_activity", { app_id: app.id, customer_ref: "cust_old" })).events.length, 0, "the backfill runs once only");
  await store.db.query(`DELETE FROM ${T}.settings WHERE key = 'customer_events_backfilled_at'`);
  await store.db.exec(CUSTOMER_EVENTS_BACKFILL);
  const trail = await ok(w.dev.client, "list_customer_activity", { app_id: app.id, customer_ref: "cust_old" });
  assert.deepEqual(
    [...trail.events].reverse().map((e) => [e.kind, e.actor.type, e.details.backfilled, e.record.id]),
    [
      ["handoff_started", "app_key", true, id],
      ["handoff_completed", "unrecorded", true, id],
    ],
  );
});

test("removing a sandbox app takes its sandbox trail with it; an app with a live customer event is refused", async () => {
  const w = await world();
  const { api, key, app, store } = w;
  await api("POST", "/v1/client_sessions", key.key, { product_ids: ["everyday-rd"], customer_ref: "cust_x" });
  let plan = await planAppRemoval(store.db, app.id);
  assert.equal(plan.rows.customer_events, 1);
  assert.ok(!plan.refusals.some((r) => /customer_events/.test(r)), plan.refusals.join("; "));
  await store.createHandoff({ id: randomUUID(), app_id: app.id, key_id: key.id, product_id: "everyday-rd", action: "deep_link", consumer_ref: "cust_x", sandbox: false, redirect_url: "https://x.example" });
  plan = await planAppRemoval(store.db, app.id);
  assert.ok(plan.refusals.some((r) => /live row.* in customer_events/.test(r)), plan.refusals.join("; "));
});
