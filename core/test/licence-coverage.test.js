import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { PGlite } from "@electric-sql/pglite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../dist/server.js";
import { Store } from "../dist/store.js";
import { applyRegulatoryModel } from "../scripts/regulatory-model.mjs";
import { CATALOG } from "./helpers.js";

// Coverage needs a licence. A state counts as covered for an app only when every regulated component of every
// product it uses is covered there by a verified licence in force, held by the firm that provides it. A Mynt
// reference product (seeded into the catalogue: published, no firm) has none, whatever an admin composes it of: its
// components read "reference" in the catalogue and never count as coverage. On the US model as data
// (schemas/regulatory/us.json). The sponsor path is in workspace-compliance.test.js and promotions.test.js.

const MODEL = JSON.parse(readFileSync(new URL("../schemas/regulatory/us.json", import.meta.url), "utf8"));

const wallet = (id, name) => ({
  id,
  name,
  product_line: "exchange",
  category: "virtual_currency",
  region: "US",
  risk_level: "moderate",
  liquidity: "high",
  typical_horizon: "short",
  return_type: "market_linked",
  regulator: "NYDFS",
  description: "Buy and sell a digital asset for dollars at a quoted price, offered in the states the firm is licensed in.",
  key_features: ["Quoted prices", "Dollars in and out"],
});
const REFERENCE = "reference-wallet";
const buy = (offered_in, provider) => ({ key: "buy", country: "us", primitive: "exchange", action: "sale", underlying: "digital_assets", ...(provider ? { provider } : {}), ...(offered_in ? { offered_in } : {}) });

async function setup() {
  const pg = new PGlite();
  // The reference product arrives the way Mynt's catalogue does: seeded, published, with no owner and no firm.
  const store = await Store.open({ query: (s, p) => pg.query(s, p), exec: (s) => pg.exec(s), close: () => pg.close() }, [...CATALOG, wallet(REFERENCE, "Reference Wallet")]);
  const connect = async (u) => {
    const [c, s] = InMemoryTransport.createLinkedPair();
    await createServer(store, u).connect(s);
    const client = new Client({ name: "licence-coverage", version: "0" });
    await client.connect(c);
    return client;
  };
  const caller = (client) => async (name, args = {}) => {
    const res = await client.callTool({ name, arguments: args });
    let data;
    try {
      data = JSON.parse(res.content[0].text);
    } catch {
      data = { error: res.content[0].text };
    }
    return { isError: res.isError ?? false, data };
  };
  const { user: adminUser } = await store.createUser("Ada", ["admin"]);
  const adminClient = await connect(adminUser);
  const admin = caller(adminClient);
  const applied = await applyRegulatoryModel({ call: admin, listTools: async () => (await adminClient.listTools()).tools, model: MODEL });
  assert.equal(applied.applied, true, JSON.stringify(applied.problems));

  // A firm holding a verified licence, with the people the licence mandates on its roster.
  const firm = async (name) => {
    const { user } = await store.createUser(name, ["innovator"]);
    const entity = await store.createEntity(user.id, { name: `${name} Inc`, registration_numbers: {}, regions: ["US"], legal_form: "company_private", incorporation: { country: "us", subdivision: "us-ny" } });
    await store.setUserEntity(user.id, entity.id);
    user.entity_id = entity.id;
    const call = caller(await connect(user));
    const hold = async (regulator_id, license_id) => {
      const held = await store.registerLicense(adminUser.id, { entity_id: entity.id, region: "US", regulator_id, license_id, registration_number: `${license_id}-1`, valid_from: null, valid_to: null });
      await store.reviewLicense(held.id, "verified", adminUser.id, "ok");
      const lt = MODEL.regulators.find((r) => r.id === regulator_id)?.license_types.find((l) => l._id === license_id);
      const people = [];
      for (const s of lt?.grc.mandatory_stakeholders.internal ?? []) {
        const p = await call("add_party", { kind: "internal", person: { name: s.name }, fills: [{ licence_id: held.id, stakeholder: s.id }] });
        assert.equal(p.isError, false, JSON.stringify(p.data));
        people.push(p.data.id);
      }
      return { ...held, people };
    };
    return { user, entity, call, hold };
  };

  // A developer's workspace with one app on `productId`, in staging, serving `states`.
  let n = 0;
  const appOn = async (productId, states) => {
    const { user } = await store.createUser(`Dev${++n}`, ["developer"]);
    const email = `dev${n}@example.com`;
    await pg.query("UPDATE financial_products.users SET email = $2 WHERE id = $1", [user.id, email]);
    const call = caller(await connect({ ...user, email }));
    const ws = (await call("create_workspace", { name: `Team ${n}` })).data;
    const app = await call("create_app", { name: `App ${n}`, description: "Buy and sell", audience: "US individuals", product_ids: [productId], workspace_id: ws.id });
    assert.ok(app.data.id, JSON.stringify(app.data));
    await pg.query("INSERT INTO financial_products.app_promotions (app_id, stage) VALUES ($1, 'staging') ON CONFLICT (app_id) DO UPDATE SET stage = EXCLUDED.stage", [app.data.id]);
    const set = await call("set_app_target_states", { app_id: app.data.id, states });
    assert.equal(set.isError, false, JSON.stringify(set.data));
    const licences = async () => {
      const r = await call("get_promotion_checks", { app_id: app.data.id, to_stage: "production" });
      assert.equal(r.isError, false, JSON.stringify(r.data));
      return { check: r.data.checks.find((c) => c.id === "licences"), can_promote: r.data.can_promote };
    };
    const coverage = async () => Object.fromEntries((await call("get_compliance_coverage", { workspace_id: ws.id })).data.states.map((s) => [s.code, s]));
    return { call, ws, app: app.data, licences, coverage };
  };
  return { pg, store, admin, adminUser, firm, appOn };
}

// A firm's own product: the wallet, offered in New York under the firm's BitLicense, published.
async function firmWallet(ctx, id = "dollar-wallet") {
  const f = await ctx.firm("Ines");
  const ny = await f.hold("nydfs", "nydfs_bitlicense");
  assert.equal((await f.call("create_product", wallet(id, "Dollar Wallet"))).isError, false);
  const composed = await f.call("set_product_composition", { product_id: id, components: [buy(["us-ny"], { by: "self" })], parties: ny.people.map((party_id) => ({ party_id, for: "buy" })) });
  assert.equal(composed.isError, false, JSON.stringify(composed.data));
  assert.equal((await f.call("test_product", { id })).data.passed, true);
  const published = await f.call("publish_product", { id });
  assert.equal(published.isError, false, JSON.stringify(published.data));
  return { f, ny, id };
}

test("a reference product an admin composed has no firm, so no licence: the app's production check fails with the reason, and no state unlocks", async () => {
  const ctx = await setup();
  const set = await ctx.admin("admin_set_product_composition", { product_id: REFERENCE, components: [buy(["us-ny"])] });
  assert.equal(set.isError, false, JSON.stringify(set.data));
  // The catalogue still shows it as a reference product: that hasn't changed.
  assert.equal(set.data.regions[0].components[0].coverage.status, "reference");

  const a = await ctx.appOn(REFERENCE, ["us-ny"]);
  const { check, can_promote } = await a.licences();
  assert.equal(check.status, "fail", check.detail);
  assert.equal(check.detail, "Reference Wallet has no firm behind it on Mynt, so no licence covers it: it needs a firm that holds a licence for it");
  assert.equal(can_promote, false);

  const s = await a.coverage();
  assert.notEqual(s["us-ny"].status, "unlocked");
  assert.deepEqual(s["us-ny"].products, []);
  assert.deepEqual(s["us-ny"].licences, []);
  assert.deepEqual(s["us-ny"].partners, []);
  assert.deepEqual(s["us-ny"].not_covered, [{ id: REFERENCE, name: "Reference Wallet", reason: check.detail }]);
  assert.ok(Object.values(s).every((x) => x.status !== "unlocked"), "nowhere");
  assert.deepEqual((await a.call("list_workspace_licences", { workspace_id: a.ws.id })).data.licences, []);
  // Nor does it make the state "available" to anyone else: no licence covers it for them either.
  const other = await ctx.appOn("fixed-deposit", ["us-ny"]);
  assert.equal((await other.coverage())["us-ny"].status, "unavailable");

  // Composed country-wide (no states listed), it's the same.
  assert.equal((await ctx.admin("admin_set_product_composition", { product_id: REFERENCE, components: [buy()] })).isError, false);
  assert.equal((await a.licences()).check.status, "fail");
  assert.ok(Object.values(await a.coverage()).every((x) => x.status !== "unlocked"));
});

test("a firm's product with a verified licence in force is covered; expired, rejected or suspended, it isn't, and the check names the component", async () => {
  const ctx = await setup();
  const { ny, id } = await firmWallet(ctx);
  const a = await ctx.appOn(id, ["us-ny"]);

  let { check, can_promote } = await a.licences();
  assert.equal(check.status, "pass", check.detail);
  assert.match(check.detail, /Covered by a licence in force for every target state: Dollar Wallet/);
  let s = await a.coverage();
  assert.equal(s["us-ny"].status, "unlocked");
  assert.deepEqual(s["us-ny"].licences.map((l) => l.id), [ny.id]);
  assert.deepEqual(s["us-ny"].not_covered, []);
  assert.equal(s["us-ca"].status, "unavailable");
  assert.match(s["us-ca"].not_covered[0].reason, /isn't offered in California/);

  // The licence's state, changed under the product (before any drift sweep pauses its sales).
  const states = [
    ["expired", "UPDATE financial_products.held_licenses SET valid_to = '2020-01-01' WHERE id = $1"],
    ["rejected", "UPDATE financial_products.held_licenses SET status = 'rejected', valid_to = NULL WHERE id = $1"],
    ["suspended", "UPDATE financial_products.held_licenses SET status = 'suspended', valid_to = NULL WHERE id = $1"],
  ];
  for (const [what, sql] of states) {
    await ctx.pg.query(sql, [ny.id]);
    ({ check, can_promote } = await a.licences());
    assert.equal(check.status, "fail", `${what}: ${check.detail}`);
    assert.equal(can_promote, false, what);
    assert.match(check.detail, /Dollar Wallet \(issuance\) has no licence in force covering it in any US state: buy \(exchange sale\): /, what);
    assert.doesNotMatch(check.detail, new RegExp(ny.id), "no licence ids in what a developer reads");
    s = await a.coverage();
    assert.equal(s["us-ny"].status, "unavailable", what);
    assert.match(s["us-ny"].not_covered[0].reason, /^buy \(exchange sale\): /, what);
  }
  // In force again: covered again.
  await ctx.pg.query("UPDATE financial_products.held_licenses SET status = 'verified', valid_to = NULL WHERE id = $1", [ny.id]);
  assert.equal((await a.licences()).check.status, "pass");
  assert.equal((await a.coverage())["us-ny"].status, "unlocked");
});

test("a firm's product built on a composed reference product isn't covered by it: nothing licenses what it rests on", async () => {
  const ctx = await setup();
  assert.equal((await ctx.admin("admin_set_product_composition", { product_id: REFERENCE, components: [buy(["us-ny"])] })).isError, false);
  const f = await ctx.firm("Ines");
  const ny = await f.hold("nydfs", "nydfs_bitlicense");
  const made = await f.call("create_product", { ...wallet("resold-wallet", "Resold Wallet"), action: "sale", underlying_product_ids: [REFERENCE] });
  assert.equal(made.isError, false, JSON.stringify(made.data));
  const regime = await f.call("set_product_composition", { product_id: "resold-wallet", components: [buy(["us-ny"], { by: "self" })], parties: ny.people.map((party_id) => ({ party_id, for: "buy" })) });
  assert.equal(regime.isError, false, JSON.stringify(regime.data));
  const us = regime.data.regions.find((r) => r.region === "US");
  assert.equal(us.components[0].coverage.status, "covered", "its own component is");
  assert.equal(us.covered, false);
  assert.match(us.foundations[0].blockers[0].reason, /Built on 'reference-wallet', which has no firm behind it on Mynt, so no licence covers it/);
  await f.call("test_product", { id: "resold-wallet" });
  const refused = await f.call("publish_product", { id: "resold-wallet" });
  assert.equal(refused.isError, true);
  assert.match(refused.data.error ?? JSON.stringify(refused.data), /has no firm behind it on Mynt/);

  // Cleared, the reference product has nothing regulated recorded, and nothing to inherit: the firm's own licence covers its own component.
  const cleared = await ctx.admin("admin_set_product_composition", { product_id: REFERENCE, components: [], clear: true, reason: "Composed by mistake" });
  assert.equal(cleared.isError, false, JSON.stringify(cleared.data));
  const after = (await f.call("get_product_regime", { product_id: "resold-wallet" })).data.regions.find((r) => r.region === "US");
  assert.equal(after.covered, true);
});

test("an admin clears a reference product's composition in so many words, with a reason, and it's audited; nothing else is cleared", async () => {
  const ctx = await setup();
  assert.equal((await ctx.admin("admin_set_product_composition", { product_id: REFERENCE, components: [buy(["us-ny"])] })).isError, false);
  assert.equal((await ctx.store.getProduct(REFERENCE)).components.length, 1);

  // An empty list alone is refused, as before; so is clearing without saying why, or with components.
  const empty = await ctx.admin("admin_set_product_composition", { product_id: REFERENCE, components: [] });
  assert.equal(empty.isError, true);
  assert.match(empty.data.error, /clear: true/);
  assert.equal((await ctx.admin("admin_set_product_composition", { product_id: REFERENCE, components: [], clear: true })).isError, true);
  assert.equal((await ctx.admin("admin_set_product_composition", { product_id: REFERENCE, components: [buy()], clear: true, reason: "Composed by mistake" })).isError, true);
  assert.equal((await ctx.store.getProduct(REFERENCE)).components.length, 1, "nothing cleared yet");
  // A firm's product is its firm's to recompose.
  const { id } = await firmWallet(ctx);
  const firms = await ctx.admin("admin_set_product_composition", { product_id: id, components: [], clear: true, reason: "Composed by mistake" });
  assert.equal(firms.isError, true);
  assert.match(firms.data.error, /Only a Mynt reference product/);
  assert.equal((await ctx.store.getProduct(id)).components.length, 1);

  const cleared = await ctx.admin("admin_set_product_composition", { product_id: REFERENCE, components: [], clear: true, reason: "Composed by mistake" });
  assert.equal(cleared.isError, false, JSON.stringify(cleared.data));
  assert.equal(cleared.data.cleared, true);
  assert.deepEqual(cleared.data.was, ["buy"]);
  assert.equal(cleared.data.regime.composed, false);
  const record = await ctx.store.getProduct(REFERENCE);
  assert.deepEqual(record.components, []);
  assert.deepEqual(record.parties, []);
  assert.equal((await ctx.store.productDerived(REFERENCE)).regime_summary.composed, false, "its stored coverage follows");
  const log = (await ctx.pg.query("SELECT actor_id::text AS actor_id, details FROM financial_products.audit_log WHERE action = 'admin_set_product_composition' AND target = $1 ORDER BY seq DESC LIMIT 1", [REFERENCE])).rows[0];
  assert.equal(log.actor_id, ctx.adminUser.id);
  assert.deepEqual(log.details, { components: 0, cleared: true, was: ["buy"], reason: "Composed by mistake" });

  // Still no licence behind it: an app on it is told the same.
  const a = await ctx.appOn(REFERENCE, ["us-ny"]);
  const { check } = await a.licences();
  assert.equal(check.status, "fail");
  assert.match(check.detail, /has no firm behind it on Mynt, so no licence covers it/);
});
