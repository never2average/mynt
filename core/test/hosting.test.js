import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { HostingService } from "../dist/hosting.js";
import { createMcpHttpServer } from "../dist/http.js";
import { ModuleRegistry } from "../dist/modules.js";
import { createServer } from "../dist/server.js";
import { publishDefined, setup, definitionFor } from "./v2-helpers.js";
import { reviewedForProduction } from "./helpers.js";

// Records what Mynt asks of the cloud.
function fakeProvider() {
  const calls = [];
  return {
    calls,
    name: "fake",
    async createVm(spec) {
      calls.push(["create", spec]);
      return { id: "vm-1" };
    },
    async lockDown(id, ip, port) {
      calls.push(["lockDown", id, ip, port]);
    },
    async powerOff(id) {
      calls.push(["powerOff", id]);
    },
    async powerOn(id) {
      calls.push(["powerOn", id]);
    },
    async deleteVm(id) {
      calls.push(["delete", id]);
    },
  };
}
const CONFIG = {
  publicUrl: "https://mynt.example.com",
  gatewayEndpoint: "203.0.113.10:51820",
  gatewayPublicKey: "G".repeat(43) + "=",
  gatewayIp: "203.0.113.10",
  region: "blr1",
  size: "s-1vcpu-2gb",
  appsDomain: "apps.example.com",
};
const WG_KEY = "A".repeat(43) + "=";

async function world({ provider = fakeProvider(), config = CONFIG } = {}) {
  const ctx = await setup();
  await publishDefined(ctx, (d) => {
    d.descriptions.documents = { kfs: "https://bank.example.com/rd/kfs.pdf" };
    return d;
  });
  await ctx.call(ctx.client, "set_product_access", {
    id: "everyday-rd",
    access_mode: "open",
    build_terms: { permitted_actions: ["display", "deep_link", "initiate_onboarding"], handoff_url: "https://bank.example.com/start" },
  });
  const hosting = await HostingService.open(ctx.store.db, provider, config, async () => "ghs_readonly");
  const sourceFiles = new Map();
  hosting.githubFetch = async (url, init) => {
    const file = decodeURIComponent(new URL(url).pathname.split("/contents/")[1]);
    assert.equal(init.headers.Authorization, "Bearer ghs_readonly");
    return sourceFiles.has(file) ? new Response(sourceFiles.get(file)) : new Response("{}", { status: 404 });
  };
  hosting.jobPollMs = 1;
  const modules = await ModuleRegistry.open(ctx.store.db);
  const connectWith = async (user) => {
    const [c, s] = InMemoryTransport.createLinkedPair();
    await createServer(ctx.store, user, { hosting, modules }).connect(s);
    const client = new Client({ name: "test", version: "0" });
    await client.connect(c);
    return client;
  };
  const { user: devUser } = await ctx.store.createUser("Dev", ["developer"]);
  const dev = await connectWith(devUser);
  const app = (await ctx.call(dev, "create_app", { name: "Saver", description: "Daily saving", audience: "Savers", product_ids: ["everyday-rd"] })).data;
  // The builds service owns build_runs; a minimal table stands in for it here.
  await ctx.store.db.exec(`CREATE TABLE IF NOT EXISTS financial_products.build_runs (id uuid PRIMARY KEY, developer_id uuid, app_id uuid, repository text, commit_sha text, status text)`);
  // And the developer's connection to the repository, approved by an admin (repo-approvals.ts).
  await ctx.store.db.exec(`CREATE TABLE IF NOT EXISTS financial_products.repo_connections (developer_id uuid, repository text, approval text)`);
  await ctx.store.db.query("INSERT INTO financial_products.repo_connections (developer_id, repository, approval) VALUES ($1, 'dev/saver', 'approved')", [devUser.id]);
  // `reviewed`: a verified build has its complete production code review (a build goes online in Production only with
  // one), unless the test is about the review itself.
  const build = async (status, sha = "a".repeat(40), { reviewed = true } = {}) => {
    const id = randomUUID();
    await ctx.store.db.query("INSERT INTO financial_products.build_runs (id, developer_id, app_id, repository, commit_sha, status) VALUES ($1, $2, $3, $4, $5, $6)", [id, devUser.id, app.id, "dev/saver", sha, status]);
    if (status === "succeeded" && reviewed) await reviewedForProduction(ctx.store.db, { appId: app.id, buildId: id, userId: devUser.id });
    return id;
  };
  const http = createMcpHttpServer(ctx.store, null, { hosting, modules }).listen(0, "127.0.0.1");
  await new Promise((r) => http.once("listening", r));
  const base = `http://127.0.0.1:${http.address().port}`;
  const api = async (method, path, token, body) => {
    const res = await fetch(`${base}${path}`, { method, headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { "Content-Type": "application/json" } : {}) }, body: body && JSON.stringify(body) });
    return { status: res.status, body: await res.json() };
  };
  const close = () => {
    http.closeAllConnections();
    http.close();
  };
  return { ...ctx, provider, hosting, modules, connectWith, devUser, dev, app, build, api, close, sourceFiles };
}

test("hosting: a locked-down VM per developer, apps from verified builds, a policy over the tunnel, and a kill switch", async () => {
  const w = await world();
  try {
    const { call, dev, api } = w;
    const tenant = (await call(dev, "request_hosting")).data;
    assert.equal(tenant.status, "provisioning");
    assert.ok("tunnel_ip" in tenant && "vm_id" in tenant, "gateway mode still shows the VM and its tunnel");
    const [, spec] = w.provider.calls.find(([c]) => c === "create");
    assert.deepEqual([spec.region, spec.size, spec.tags], ["blr1", "s-1vcpu-2gb", ["mynt-tenant"]]);
    assert.match(spec.userData, /wg genkey/, "the VM makes its own WireGuard key");
    assert.match(spec.userData, /--runtime runsc --read-only/, "apps run under gVisor, read-only");
    assert.doesNotMatch(spec.userData, /PrivateKey = [A-Za-z0-9+/]{43}=/, "no private key is ever sent to it");
    const token = spec.userData.match(/\\"token\\":\\"([A-Za-z0-9_-]+)\\"/)[1];
    assert.equal((await call(dev, "request_hosting")).data.id, tenant.id, "one VM per developer");

    // It registers once, gets its tunnel address, and is locked down to WireGuard to the gateway.
    assert.equal((await api("POST", "/v1/hosting/bootstrap", null, { token, wg_public_key: "not a key" })).status, 400);
    const reg = await api("POST", "/v1/hosting/bootstrap", null, { token, wg_public_key: WG_KEY });
    assert.equal(reg.status, 201, JSON.stringify(reg.body));
    assert.equal(reg.body.tunnel_ip, "10.88.1.2");
    assert.deepEqual(w.provider.calls.find(([c]) => c === "lockDown"), ["lockDown", "vm-1", "203.0.113.10", 51820]);
    assert.equal((await api("POST", "/v1/hosting/bootstrap", null, { token, wg_public_key: WG_KEY })).status, 401, "the token works once");
    const agent = reg.body.agent_token;

    // Only builds Mynt verified are deployed.
    const failed = await w.build("failed");
    assert.match((await call(dev, "deploy_app", { app_id: w.app.id, build_id: failed })).data.error, /didn't pass Mynt's verification/);
    const ok = await w.build("succeeded");
    // Only through a repository connection an admin approved.
    await w.store.db.query("UPDATE financial_products.repo_connections SET approval = 'pending_approval'");
    assert.match((await call(dev, "deploy_app", { app_id: w.app.id, build_id: ok })).data.error, /Waiting for an admin to approve access to dev\/saver/);
    await w.store.db.query("UPDATE financial_products.repo_connections SET approval = 'approved'");
    const deployed = await call(dev, "deploy_app", { app_id: w.app.id, build_id: ok });
    assert.equal(deployed.isError, false, JSON.stringify(deployed.data));
    assert.equal(deployed.data.port, 9000);
    assert.equal(deployed.data.environment, "sandbox");
    // Production gates real money: published but not in production, it still gets a sandbox key; in production, live.
    await w.store.db.query("UPDATE financial_products.apps SET status = 'published' WHERE id = $1", [w.app.id]);
    assert.equal((await call(dev, "deploy_app", { app_id: w.app.id, build_id: ok })).data.environment, "sandbox");
    await w.store.db.query("INSERT INTO financial_products.app_promotions (app_id, stage) VALUES ($1, 'production') ON CONFLICT (app_id) DO UPDATE SET stage = 'production'", [w.app.id]);
    // A live key is sealed with the live vault key: set one for this deploy only.
    const vault = process.env.MYNT_VAULT_KEY;
    process.env.MYNT_VAULT_KEY = Buffer.alloc(32, 7).toString("base64");
    const live = await call(dev, "deploy_app", { app_id: w.app.id, build_id: ok });
    if (vault === undefined) delete process.env.MYNT_VAULT_KEY;
    else process.env.MYNT_VAULT_KEY = vault;
    assert.equal(live.data.environment, "live", JSON.stringify(live.data));
    await w.store.db.query("UPDATE financial_products.apps SET status = 'draft' WHERE id = $1", [w.app.id]);
    await w.store.db.query("DELETE FROM financial_products.app_promotions WHERE app_id = $1", [w.app.id]);
    await w.store.db.query("UPDATE financial_products.api_keys SET status = 'revoked' WHERE app_id = $1 AND environment = 'live'", [w.app.id]);
    await call(dev, "deploy_app", { app_id: w.app.id, build_id: ok });
    assert.ok(deployed.data.egress.includes("bank.example.com") && deployed.data.egress.includes("mynt.example.com") && !deployed.data.egress.includes("evil.example.com"));

    // The agent's policy: the verified commit, a read-only token to fetch it, the app's dedicated key.
    assert.equal((await api("GET", "/v1/hosting/policy", "wrong")).status, 401);
    const policy = (await api("GET", "/v1/hosting/policy", agent)).body;
    const [a] = policy.apps;
    assert.equal(a.commit_sha, "a".repeat(40));
    assert.equal(a.source_url, `https://api.github.com/repos/dev/saver/tarball/${"a".repeat(40)}`);
    assert.equal(a.source_token, "ghs_readonly");
    assert.match(a.app_key, /^mynt_test_/);
    assert.equal(a.tunnel_ip, "10.88.1.2");
    const sealed = (await w.store.db.query("SELECT app_key_sealed FROM financial_products.hosted_apps")).rows[0].app_key_sealed;
    assert.ok(!sealed.includes(a.app_key), "the app key is stored sealed");

    // The gateway's peers and the edge's routes.
    assert.match(await w.hosting.wireguardPeers(), new RegExp(`PublicKey = ${WG_KEY.replace(/[+/=]/g, "\\$&")}\\nAllowedIPs = 10.88.1.2/32`));
    assert.deepEqual(await w.hosting.routes(), [{ host: `${w.app.id.slice(0, 8)}.apps.example.com`, upstream: "10.88.1.2:9000" }]);

    // The kill switch: off the gateway at once, powered off; resume brings it back.
    const { user: adminUser } = await w.store.createUser("Ada", ["admin"]);
    const admin = await w.connectWith(adminUser);
    assert.equal((await call(admin, "suspend_tenant", { tenant_id: tenant.id, reason: "abuse report" })).data.status, "suspended");
    assert.ok(w.provider.calls.some(([c, id]) => c === "powerOff" && id === "vm-1"));
    assert.equal(await w.hosting.wireguardPeers(), "");
    assert.deepEqual(await w.hosting.routes(), []);
    assert.deepEqual((await api("GET", "/v1/hosting/policy", agent)).body, { apps: [], status: "suspended" });
    assert.equal((await call(admin, "resume_tenant", { tenant_id: tenant.id })).data.status, "running");
    assert.equal((await api("GET", "/v1/hosting/policy", agent)).body.apps.length, 1);

    assert.equal((await call(dev, "undeploy_app", { app_id: w.app.id })).isError, false);
    assert.deepEqual((await api("GET", "/v1/hosting/policy", agent)).body.apps, []);
  } finally {
    w.close();
  }
});

test("hosting: developers see and work their hosted app through the VM's agent, never on the VM itself", async () => {
  const w = await world();
  try {
    const { call, dev, api } = w;
    await call(dev, "request_hosting");
    const [, spec] = w.provider.calls.find(([c]) => c === "create");
    assert.match(spec.userData, /mynt-agent-commands/, "the VM runs a command loop next to the reconcile loop");
    assert.match(spec.userData, /grep -Eqx 'mynt-app-\[0-9a-f\]\{8\}'/, "it only ever touches app containers");
    assert.match(spec.userData, /docker exec "\$NAME" sh -c/, "exec runs inside the app's container");
    const token = spec.userData.match(/\\"token\\":\\"([A-Za-z0-9_-]+)\\"/)[1];
    const agent = (await api("POST", "/v1/hosting/bootstrap", null, { token, wg_public_key: WG_KEY })).body.agent_token;
    const container = `mynt-app-${w.app.id.slice(0, 8)}`;

    assert.match((await call(dev, "app_logs", { app_id: w.app.id })).data.error, /isn't hosted on your VM/);
    await call(dev, "deploy_app", { app_id: w.app.id, build_id: await w.build("succeeded") });

    // The VM's agent: claims what's queued, runs it, reports back; the developer's call waits for it.
    const answer = async (output, exit_code = 0) => {
      for (let i = 0; i < 50; i++) {
        const { body } = await api("GET", "/v1/hosting/commands", agent);
        if (body.commands.length) {
          for (const c of body.commands) assert.equal((await api("POST", `/v1/hosting/commands/${c.id}/result`, agent, { exit_code, output })).status, 200);
          return body.commands;
        }
        await new Promise((r) => setTimeout(r, 50));
      }
      throw new Error("nothing queued");
    };
    const [logs, claimed] = await Promise.all([call(dev, "app_logs", { app_id: w.app.id, tail: 50 }), answer("ready on 8080\nMYNT_API_KEY=mynt_test_abcdefgh12345678")]);
    assert.deepEqual(claimed.map((c) => [c.kind, c.container, c.args]), [["logs", container, { tail: 50 }]]);
    assert.equal(logs.data.exit_code, 0);
    assert.equal(logs.data.output, "ready on 8080\nMYNT_API_KEY=[redacted]", "secrets are scrubbed");

    const [ran, [exec]] = await Promise.all([call(dev, "app_run", { app_id: w.app.id, command: "wget -qO- localhost:8080/healthz" }), answer('{"ok":true}')]);
    assert.deepEqual([exec.kind, exec.args], ["exec", { command: "wget -qO- localhost:8080/healthz", timeout_seconds: 30 }]);
    assert.equal(ran.data.output, '{"ok":true}');
    const [restarted] = await Promise.all([call(dev, "restart_app", { app_id: w.app.id }), answer(container)]);
    assert.equal(restarted.data.kind, "restart");

    // Results only from the VM that claimed the command, once.
    const [status] = await Promise.all([
      call(dev, "app_status", { app_id: w.app.id }),
      (async () => {
        const [c] = await answer("running");
        assert.equal((await api("POST", `/v1/hosting/commands/${c.id}/result`, agent, { exit_code: 0, output: "again" })).status, 404);
        assert.equal((await api("POST", `/v1/hosting/commands/${c.id}/result`, "wrong", { exit_code: 0, output: "x" })).status, 401);
      })(),
    ]);
    assert.equal(status.data.output, "running");

    // Someone else's app, and an audit trail.
    const { user: otherUser } = await w.store.createUser("Other", ["developer"]);
    const other = await w.connectWith(otherUser);
    assert.match((await call(other, "app_run", { app_id: w.app.id, command: "id" })).data.error, /No app of yours/);
    const audit = (await w.store.db.query("SELECT action, details FROM financial_products.audit_log WHERE action LIKE 'app_%' ORDER BY created_at")).rows;
    assert.deepEqual(audit.map((r) => r.action), ["app_logs", "app_exec", "app_restart", "app_status"]);
  } finally {
    w.close();
  }
});

// A direct provider (Freestyle-shaped): records what Mynt does to each VM.
function fakeDirect() {
  const calls = [];
  const egress = new Map();
  const injected = new Map();
  const routes = new Map();
  const deleted = [];
  return {
    calls,
    egress,
    injected,
    routes,
    deleted,
    name: "freestyle",
    direct: true,
    deployExit: 0,
    runtime: "runc",
    egressHistory: [],
    async usage() {
      return { seconds: 7200 };
    },
    async createVm(slug) {
      calls.push(["create", slug]);
      return { id: `vm-${slug}` };
    },
    async run(vmId, command, opts = {}) {
      calls.push(["run", vmId, command, opts]);
      if (command.includes("useradd")) return { exitCode: 0, stdout: `29.1.3\nruntime: ${this.runtime}\n`, stderr: "" };
      if (command.includes("nohup bash")) {
        this.job = opts.env;
        return { exitCode: 0, stdout: "started\n", stderr: "" };
      }
      if (command.startsWith("cat ") && command.includes(".exit")) return { exitCode: 0, stdout: `${this.deployExit}\n`, stderr: "" };
      if (command.startsWith("tail -c 8000")) return { exitCode: 0, stdout: this.deployExit ? `npm ERR! source token ${this.job.SOURCE_TOKEN}` : "running", stderr: "" };
      if (command.includes("docker logs")) return { exitCode: 0, stdout: "listening on 8080\nMYNT_API_KEY=mynt_test_abcdefgh12345678\n", stderr: "" };
      return { exitCode: 0, stdout: "ok", stderr: "" };
    },
    async setEgress(vmId, hosts, inject = {}) {
      egress.set(vmId, hosts);
      injected.set(vmId, inject);
      this.egressHistory.push([vmId, hosts]);
    },
    async setRoute(vmId, domain, port) {
      routes.set(domain, `${vmId}:${port}`);
    },
    async removeRoute(domain) {
      routes.delete(domain);
    },
    async pause(vmId) {
      calls.push(["pause", vmId]);
    },
    async start(vmId) {
      calls.push(["start", vmId]);
    },
    async deleteVm(vmId) {
      deleted.push(vmId);
    },
    async grantAccess(vmIds, user, expiresAt) {
      calls.push(["grant", vmIds, user]);
      const n = calls.length;
      return { ssh: Object.fromEntries(vmIds.map((v) => [v, `ssh ${v}+${user}:tok_${n}@beta-ssh.freestyle.sh`])), expires_at: expiresAt.toISOString(), identity: `idn-${n}` };
    },
    async revokeAccess(identity) {
      calls.push(["revoke", identity]);
    },
  };
}

test("direct hosting (Freestyle): a VM per app, its key added at the edge and never on the VM, built from the verified commit, routed, and SSH logins", async () => {
  const provider = fakeDirect();
  const w = await world({ provider, config: { ...CONFIG, gatewayEndpoint: "", gatewayPublicKey: "", gatewayIp: "", appsDomain: null } });
  try {
    const { call, dev, api } = w;
    const tenant = (await call(dev, "request_hosting")).data;
    assert.equal(tenant.status, "running", "no bootstrap, no tunnel: ready at once");
    for (const k of ["vm_id", "tunnel_ip", "wg_public_key"]) assert.ok(!(k in tenant), `no ${k} under direct hosting`);
    for (const k of ["vm_id", "tunnel_ip", "wg_public_key"]) assert.ok(!(k in (await call(dev, "hosting_status")).data.tenant), `hosting_status shows no ${k}`);
    assert.equal(provider.calls.length, 0, "no VM until an app is deployed");
    assert.equal((await api("POST", "/v1/hosting/bootstrap", null, { token: "x".repeat(32), wg_public_key: WG_KEY })).status, 401, "nothing to bootstrap");
    assert.match((await call(dev, "vm_access", {})).data.error, /deploy one first/);

    const deployed = (await call(dev, "deploy_app", { app_id: w.app.id, build_id: await w.build("succeeded") })).data;
    assert.equal(deployed.status, "deploying");
    assert.equal(deployed.url, `https://mynt-${w.app.id.slice(0, 8)}.style.dev`);
    await w.hosting.pending;
    const vm = `vm-mynt-a-${w.app.id.slice(0, 8)}`;
    assert.deepEqual(provider.calls[0], ["create", `mynt-a-${w.app.id.slice(0, 8)}`], "the app's own VM");
    const setup = provider.calls[1];
    assert.match(setup[2], /useradd --create-home --shell \/bin\/bash developer[\s\S]*usermod -aG docker developer/);
    assert.match(setup[2], /gvisor\/releases\/release\/\d{8}\/x86_64[\s\S]*sha512sum -c gvisor\.tar\.bz2\.sha512/, "gVisor from a pinned, checksummed release");
    assert.deepEqual(provider.egressHistory[0], [vm, ["storage.googleapis.com"]], "only gVisor's host during setup");

    // The key: injected for Mynt's host at the edge, a placeholder in the app.
    const key = (await w.store.db.query("SELECT app_key_sealed FROM financial_products.hosted_apps")).rows[0].app_key_sealed;
    const inject = provider.injected.get(vm);
    assert.deepEqual(Object.keys(inject), ["mynt.example.com"]);
    assert.match(inject["mynt.example.com"]["x-mynt-app-key"], /^mynt_test_[A-Za-z0-9_-]{16,}$/, "a header of its own, never Authorization");
    assert.ok(!key.includes(inject["mynt.example.com"]["x-mynt-app-key"]), "the key is stored sealed");
    assert.ok(!provider.egress.get(vm).includes("mynt.example.com"), "Mynt's host only through the injecting rule");
    assert.ok(provider.egress.get(vm).includes("bank.example.com") && provider.egress.get(vm).includes("registry.npmjs.org"));
    const run = provider.calls.find(([c, , cmd]) => c === "run" && cmd.includes("nohup bash"));
    assert.equal(run[1], vm);
    assert.equal(run[3].env.MYNT_API_KEY, "mynt_test_injected_at_edge", "the app only ever sees a placeholder");
    const real = inject["mynt.example.com"]["x-mynt-app-key"];
    assert.ok(!JSON.stringify(provider.calls).includes(real), "the real key is never sent to the VM");
    assert.equal(run[3].env.SOURCE_TOKEN, "ghs_readonly");
    assert.equal(run[3].env.SOURCE_URL, `https://api.github.com/repos/dev/saver/tarball/${"a".repeat(40)}`);
    assert.equal(run[3].env.COMPOSE_FILE_NAME, "", "no compose file: its Dockerfile");
    assert.equal(run[3].env.RUNTIME, "runc", "gVisor didn't install on this VM: Docker's runtime");
    assert.match(run[3].env.JOB_SCRIPT, /docker run -d --name "\$NAME" --runtime "\$RUNTIME"/);
    assert.match(run[3].env.JOB_SCRIPT, /-v \/etc\/ssl\/certs\/ca-certificates\.crt:\/etc\/mynt\/ca\.crt:ro -e SSL_CERT_FILE=\/etc\/mynt\/ca\.crt -e NODE_EXTRA_CA_CERTS=/, "the app trusts the edge's CA");
    assert.ok(!run[2].includes("ghs_readonly"), "secrets travel as environment, never in the command");
    assert.match(run[3].env.JOB_SCRIPT, /--read-only --tmpfs \/tmp --cap-drop ALL/);
    assert.equal(provider.routes.get(`mynt-${w.app.id.slice(0, 8)}.style.dev`), `${vm}:9000`);
    const status = (await call(dev, "hosting_status")).data;
    assert.equal(status.apps[0].status, "running");
    assert.deepEqual(status.usage, { vms: 1, hours: 2, usd_estimate: 0.4, usd_per_hour: 0.2 });

    // Commands run at once on the app's VM; the developer's command arrives as $CMD, not in the script.
    const logs = (await call(dev, "app_logs", { app_id: w.app.id, tail: 20 })).data;
    assert.equal(logs.output, "listening on 8080\nMYNT_API_KEY=[redacted]\n");
    const ran = await call(dev, "app_run", { app_id: w.app.id, command: "cat /etc/hostname; rm -rf /" });
    assert.equal(ran.isError, false);
    const exec = provider.calls.findLast(([c]) => c === "run");
    assert.equal(exec[1], vm);
    assert.match(exec[2], /docker compose -p mynt-app-[0-9a-f]{8} exec -T [\s\S]* else timeout 30 docker exec mynt-app-[0-9a-f]{8} sh -c "\$CMD"/);
    assert.equal(exec[3].env.CMD, "cat /etc/hostname; rm -rf /");

    // SSH logins for the developer's own user on each app's VM; new ones revoke the last.
    const first = (await call(dev, "vm_access", { hours: 2 })).data;
    assert.deepEqual(first.logins.map((l) => l.app_id), [w.app.id]);
    assert.match(first.logins[0].ssh, new RegExp(`^ssh ${vm}\\+developer:tok_\\d+@beta-ssh\\.freestyle\\.sh$`));
    const second = (await call(dev, "vm_access", {})).data;
    assert.notEqual(second.logins[0].ssh, first.logins[0].ssh);
    assert.ok(provider.calls.some(([c, id]) => c === "revoke" && id.startsWith("idn-")), "the previous logins are revoked");

    // A redeploy reuses the app's VM; a failed build says why, without the secrets.
    provider.deployExit = 1;
    await call(dev, "deploy_app", { app_id: w.app.id, build_id: await w.build("succeeded", "b".repeat(40)) });
    await w.hosting.pending;
    assert.equal(provider.calls.filter(([c]) => c === "create").length, 1, "same VM");
    const failed = (await call(dev, "hosting_status")).data.apps[0];
    assert.equal(failed.status, "stopped");
    assert.match(failed.error, /npm ERR! source token/);
    assert.doesNotMatch(failed.error, /ghs_readonly/);

    // Kill switch pauses every app VM; undeploy deletes the app's VM (its rules and key go with it).
    const { user: adminUser } = await w.store.createUser("Ada", ["admin"]);
    await call(await w.connectWith(adminUser), "suspend_tenant", { tenant_id: tenant.id, reason: "abuse report" });
    assert.ok(provider.calls.some(([c, id]) => c === "pause" && id === vm));
    await w.hosting.resume(tenant.id);
    assert.ok(provider.calls.some(([c, id]) => c === "start" && id === vm));
    assert.equal((await call(dev, "undeploy_app", { app_id: w.app.id })).isError, false);
    assert.equal(provider.routes.size, 0);
    assert.deepEqual(provider.deleted, [vm]);
  } finally {
    w.close();
  }
});

test("compose files: what Mynt refuses, which services it serves, and the override it adds", async () => {
  const { readFileSync } = await import("node:fs");
  const { checkCompose, composeOverride } = await import("../dist/compose.js");
  const template = checkCompose(readFileSync(new URL("../workspaces/coding-build/templates/mynt-app/compose.yaml", import.meta.url), "utf8"));
  assert.deepEqual(template, {
    errors: [],
    services: ["api", "web"],
    exposed: [
      { service: "api", expose: "api", port: 3000 },
      { service: "web", expose: "web", port: 8080 },
    ],
    noNewPrivileges: ["api", "web", "mobile"],
  }, "the starter app is accepted; mobile is behind a profile; its services already set no-new-privileges");
  const bad = checkCompose(`services:
  a:
    image: x
    privileged: true
    network_mode: host
    cap_add: [SYS_ADMIN]
    volumes: ["/var/run/docker.sock:/var/run/docker.sock", "data:/data"]
    ports: ["8080:80", "127.0.0.1:9000:9000"]
    security_opt: ["seccomp=unconfined"]
  b:
    build: ../outside
    pid: host
    labels: { mynt.expose: Web!, mynt.port: "80" }
`);
  assert.deepEqual(bad.errors, [
    "a: privileged mode isn't allowed",
    "a: network_mode: host isn't allowed",
    "a: cap_add isn't allowed",
    "a: host mounts aren't allowed (use named volumes)",
    "a: unconfined security options aren't allowed",
    "a: port 8080:80 is published beyond loopback (Mynt serves labelled services itself)",
    "b: pid: host isn't allowed",
    "b: the build context must be inside the repository",
    "b: mynt.expose must be a short lowercase name, e.g. web or api",
  ]);
  assert.match(checkCompose("services: [").errors[0], /isn't valid YAML/);
  assert.deepEqual(checkCompose("services:\n  a:\n    image: x\n").errors, ["No service is labelled mynt.expose (with mynt.port), so there's nothing to serve"]);
  // The template's services set no-new-privileges themselves: compose appends override lists, so Mynt adding it
  // again would list it twice and compose would refuse the project. A service without it gets it from Mynt.
  const override = JSON.parse(composeOverride(template, { api: 9000, web: 9001 }));
  assert.deepEqual(override.services.web, { mem_limit: "1g", cpus: 1, restart: "unless-stopped", ports: ["9001:8080"] });
  assert.deepEqual(override.services.api.ports, ["9000:3000"]);
  const plain = checkCompose("services:\n  web:\n    image: x\n    labels: { mynt.expose: web, mynt.port: \"80\" }\n");
  assert.deepEqual(JSON.parse(composeOverride(plain, { web: 9001 })).services.web.security_opt, ["no-new-privileges:true"]);
  assert.deepEqual(
    checkCompose("services:\n  web:\n    image: x\n    security_opt: [\"no-new-privileges:false\"]\n    labels: { mynt.expose: web, mynt.port: \"80\" }\n").errors,
    ["web: no-new-privileges can't be turned off"],
  );
});

test("direct hosting: a compose app runs as a project, each labelled service on its own address", async () => {
  const { readFileSync } = await import("node:fs");
  const provider = fakeDirect();
  const w = await world({ provider, config: { ...CONFIG, gatewayEndpoint: "", gatewayPublicKey: "", gatewayIp: "", appsDomain: null } });
  try {
    const { call, dev } = w;
    provider.runtime = "runsc";
    await call(dev, "request_hosting");
    w.sourceFiles.set("compose.yaml", "services:\n  web:\n    image: x\n    privileged: true\n");
    const refused = await call(dev, "deploy_app", { app_id: w.app.id, build_id: await w.build("succeeded") });
    assert.match(refused.data.error, /Mynt can't host this compose file: web: privileged mode isn't allowed/);
    assert.ok(!provider.calls.some(([c, , cmd]) => c === "run" && cmd.includes("nohup")), "nothing ran");

    w.sourceFiles.set("compose.yaml", readFileSync(new URL("../workspaces/coding-build/templates/mynt-app/compose.yaml", import.meta.url), "utf8"));
    const deployed = (await call(dev, "deploy_app", { app_id: w.app.id, build_id: await w.build("succeeded", "c".repeat(40)) })).data;
    const id = w.app.id.slice(0, 8);
    assert.deepEqual(deployed.services.map((x) => [x.expose, x.port, x.url]), [
      ["api", 9000, `https://mynt-${id}-api.style.dev`],
      ["web", 9001, `https://mynt-${id}.style.dev`],
    ]);
    await w.hosting.pending;
    const job = provider.job;
    assert.equal(job.COMPOSE_FILE_NAME, "compose.yaml");
    assert.deepEqual(JSON.parse(job.COMPOSE_OVERRIDE).services.web.ports, ["9001:8080"]);
    assert.equal(JSON.parse(job.COMPOSE_OVERRIDE).services.api.runtime, "runsc", "every service under gVisor");
    assert.deepEqual(JSON.parse(job.COMPOSE_OVERRIDE).services.api.volumes, ["/etc/ssl/certs/ca-certificates.crt:/etc/mynt/ca.crt:ro"]);
    assert.equal(JSON.parse(job.COMPOSE_OVERRIDE).services.api.environment.NODE_EXTRA_CA_CERTS, "/etc/mynt/ca.crt");
    assert.equal(job.MYNT_API_KEY, "mynt_test_injected_at_edge");
    assert.equal(job.RUNTIME, "runsc");
    assert.equal(job.MYNT_API_ORIGIN, "https://mynt.example.com");
    assert.match(job.JOB_SCRIPT, /docker compose -p "\$NAME" -f "\$COMPOSE_FILE_NAME" -f \.mynt-override\.json up -d --build --remove-orphans --wait/);
    assert.equal(provider.routes.get(`mynt-${id}.style.dev`), `vm-mynt-a-${id}:9001`);
    assert.equal(provider.routes.get(`mynt-${id}-api.style.dev`), `vm-mynt-a-${id}:9000`);
    const status = (await call(dev, "hosting_status")).data.apps[0];
    assert.equal(status.status, "running");
    assert.equal(status.services.length, 2);

    // Commands name a service; it travels as $SERVICE, not in the script.
    await call(dev, "app_logs", { app_id: w.app.id, service: "api", tail: 10 });
    const logs = provider.calls.findLast(([c]) => c === "run");
    assert.match(logs[2], new RegExp(`docker compose -p mynt-app-${id} logs --timestamps --tail 10 \\$SERVICE`));
    assert.equal(logs[3].env.SERVICE, "api");
    assert.match((await call(dev, "app_run", { app_id: w.app.id, service: "api; rm -rf /", command: "id" })).data.error ?? "", /Invalid|invalid|match/i, "service names are checked");

    // Status covers every service's container, stopped ones too, with how often Docker restarted it.
    const run = provider.run.bind(provider);
    let statusCmd;
    provider.run = async (vmId, command, opts) => {
      statusCmd = command;
      return { exitCode: 0, stdout: "api: restarting since 2026-01-01T00:00:00Z, health unhealthy, restarts 7, image app-api\n", stderr: "" };
    };
    const status2 = (await call(dev, "app_status", { app_id: w.app.id })).data;
    assert.match(statusCmd, new RegExp(`then docker inspect -f '\\{\\{index \\.Config\\.Labels "com\\.docker\\.compose\\.service"\\}\\}: [^']*restarts \\{\\{\\.RestartCount\\}\\}[^']*' \\$\\(docker compose -p mynt-app-${id} ps -aq\\)`));
    assert.match(status2.output, /^api: restarting .*, restarts 7, /);
    provider.run = run;

    assert.equal((await call(dev, "undeploy_app", { app_id: w.app.id })).isError, false);
    assert.equal(provider.routes.size, 0, "every service's route is removed");
    assert.deepEqual(provider.deleted, [`vm-mynt-a-${id}`], "undeploy deletes the app's VM");
  } finally {
    w.close();
  }
});

test("Freestyle provider: egress rules diffed per VM, npm by its addresses, routes by shape, SSH logins scoped to one user", async () => {
  const { FreestyleProvider } = await import("../dist/freestyle.js");
  const tls = [{ id: "tls-old", domain: "old.example.com", source: { vmId: "vm-1" }, destination: { public: true } }, { id: "tls-other", domain: "x.example.com", source: { vmId: "vm-2" }, destination: { public: true } }];
  const fw = [{ id: "fw-stale", source: { vmId: "vm-1" }, destination: { cidr: "198.51.100.9/32" } }];
  const sent = [];
  const fetch = async (url, init) => {
    const path = url.replace("https://api.freestyle.sh/v5", "");
    const body = init.body ? JSON.parse(init.body) : undefined;
    sent.push([init.method, path, body]);
    assert.match(init.headers.Authorization, /^Bearer fs_key$/);
    const reply = (v, status = 200) => new Response(JSON.stringify(v), { status });
    if (init.method === "GET" && path === "/tls") return reply({ rules: tls });
    if (init.method === "GET" && path === "/firewall/rules") return reply({ rules: fw });
    if (init.method === "POST" && path === "/identities") return reply({ id: "idn-1", managed: false });
    if (init.method === "POST" && path === "/identities/idn-1/tokens") return reply({ id: "tok", token: "secret_token", expiresAt: body.expiresAt });
    return reply({});
  };
  const p = new FreestyleProvider("fs_key", { fetch, resolve4: async (h) => (h === "registry.npmjs.org" ? ["104.16.1.35", "104.16.2.35"] : []) });

  await p.setEgress("vm-1", ["api.github.com", "registry.npmjs.org"]);
  const writes = sent.filter(([m]) => m !== "GET");
  assert.deepEqual(writes, [
    ["DELETE", "/firewall/rules/fw-stale", undefined],
    ["POST", "/firewall/rules", { action: "allow", source: { vmId: "vm-1" }, destination: { cidr: "104.16.1.35/32" } }],
    ["POST", "/firewall/rules", { action: "allow", source: { vmId: "vm-1" }, destination: { cidr: "104.16.2.35/32" } }],
    ["DELETE", "/tls/tls-old", undefined],
    ["POST", "/tls", { action: "allow", domain: "api.github.com", source: { vmId: "vm-1" }, destination: { public: true } }],
  ], "another VM's rules are untouched; npm goes by address");

  sent.length = 0;
  await p.setRoute("vm-1", "app.style.dev", 9000);
  assert.deepEqual(sent.at(-1), ["POST", "/tls", { action: "allow", domain: "app.style.dev", protocol: "http", source: { public: true }, destination: { vmId: "vm-1", port: 9000 } }]);

  sent.length = 0;
  await p.setEgress("vm-1", ["api.github.com"], { "mynt.example.com": { authorization: "Bearer mynt_live_x" } });
  assert.ok(sent.some(([m, path, b]) => m === "POST" && path === "/tls" && b.domain === "mynt.example.com" && b.transform[0].headers.authorization === "Bearer mynt_live_x"), "Mynt's host gets an injecting rule");
  const access = await p.grantAccess(["vm-1", "vm-2"], "developer", new Date("2026-11-01T00:00:00Z"));
  const usage = await new FreestyleProvider("fs_key", {
    fetch: async () => new Response(JSON.stringify({ totalRunSeconds: 0, createdAt: new Date(Date.now() - 3600e3).toISOString() })),
  }).usage("vm-1");
  assert.ok(usage.seconds >= 3599 && usage.seconds < 3700, "a run-seconds of 0 still counts the hour since creation");
  assert.deepEqual(access.ssh, { "vm-1": "ssh vm-1+developer:secret_token@beta-ssh.freestyle.sh", "vm-2": "ssh vm-2+developer:secret_token@beta-ssh.freestyle.sh" });
  assert.ok(sent.some(([m, path, b]) => m === "POST" && path === "/identities/idn-1/permissions/vm" && b.allowedLinuxUsers[0] === "developer" && b.allowedLinuxUsers.length === 1));
});

test("modules: manifests checked against live contracts, namespaces owned, outdated once a contract changes", async () => {
  const w = await world();
  try {
    const { call, dev } = w;
    const manifest = (over = {}) => ({
      module: "@asha/rd-planner",
      version: "1.0.0",
      description: "Plans a recurring deposit and sets up its mandate",
      runtime: "client",
      built_on: [{ product_id: "everyday-rd", contract_version: 1, actions: ["view_offers", "mandate_setup"] }],
      exports: [{ name: "RdPlanner", kind: "component", renders_documents: ["kfs"] }],
      consent_purposes: ["mandate_setup"],
      ...over,
    });
    const errors = async (m) => (await call(dev, "check_module", { manifest: m })).data.errors.join("\n");
    assert.match(await errors(manifest({ consent_purposes: [] })), /declare consent purpose 'mandate_setup'/);
    assert.match(await errors(manifest({ exports: [{ name: "RdPlanner", kind: "component" }] })), /must render document 'kfs'/);
    assert.match(await errors(manifest({ built_on: [{ product_id: "everyday-rd", contract_version: 1, actions: ["premature_closure"] }] })), /a client module can't use 'premature_closure'/);
    assert.match(await errors(manifest({ built_on: [{ product_id: "everyday-rd", contract_version: 7, actions: ["view_offers"] }] })), /on contract version 1, not 7/);
    assert.match(await errors(manifest({ source_build_id: randomUUID() })), /No build of yours/);

    const published = await call(dev, "publish_module", { manifest: manifest({ source_build_id: await w.build("succeeded") }) });
    assert.equal(published.isError, false, JSON.stringify(published.data));
    assert.equal(published.data.verified, true);
    assert.match((await call(dev, "publish_module", { manifest: manifest() })).data.error, /already published/);

    const { user: rivalUser } = await w.store.createUser("Ravi", ["developer"]);
    const rival = await w.connectWith(rivalUser);
    assert.match((await call(rival, "publish_module", { manifest: manifest({ module: "@asha/other", version: "1.0.0" }) })).data.error, /belongs to another developer/);
    const listed = (await call(rival, "list_modules", { query: "planner" })).data;
    assert.deepEqual(listed.map((m) => [m.module, m.verified, m.current, m.mine]), [["@asha/rd-planner", true, true, false]]);

    // The product publishes contract version 2: the module is outdated until republished on it.
    const def = definitionFor(w, (await w.store.grcRecords(w.entity.id)).find((r) => r.section === "risk_models").id);
    def.descriptions.documents = { kfs: "https://bank.example.com/rd/kfs.pdf" };
    def.descriptions.summary = "A daily recurring deposit, now with a higher rate.";
    assert.equal((await call(w.client, "set_product_definition", { product_id: "everyday-rd", definition: def })).isError, false);
    await call(w.client, "test_product", { id: "everyday-rd" });
    assert.equal((await call(w.client, "publish_product", { id: "everyday-rd" })).isError, false);
    assert.equal((await call(rival, "list_modules", {})).data[0].current, false);
  } finally {
    w.close();
  }
});

test("direct hosting: a provider's passing 5xx while a deploy runs is ridden out; a persistent one, quota exhaustion or a real error fails the app", async () => {
  const outage = 'Freestyle POST /vms/vm-1/exec-await: 503 {"code":"INTERNAL_ERROR"}';
  // Each case deploys a fresh app; the provider's status poll throws `failures` times with `msg` (Infinity: always).
  const deployWith = async (msg, failures) => {
    const provider = fakeDirect();
    const run = provider.run.bind(provider);
    let polls = 0;
    provider.run = async (vmId, command, opts) => {
      if (command.startsWith("cat ") && command.includes(".exit") && polls++ < failures) throw new Error(msg);
      return run(vmId, command, opts);
    };
    const w = await world({ provider, config: { ...CONFIG, gatewayEndpoint: "", gatewayPublicKey: "", gatewayIp: "", appsDomain: null } });
    try {
      await w.call(w.dev, "request_hosting");
      await w.call(w.dev, "deploy_app", { app_id: w.app.id, build_id: await w.build("succeeded") });
      await w.hosting.pending;
      const row = (await w.store.db.query("SELECT status, error FROM financial_products.hosted_apps WHERE app_id = $1", [w.app.id])).rows[0];
      return { ...row, polls };
    } finally {
      w.close();
    }
  };

  const passing = await deployWith(outage, 3);
  assert.equal(passing.status, "running", "a passing outage is ridden out");
  assert.equal(passing.polls, 4);

  const grace = HostingService.TRANSIENT_GRACE_MS;
  HostingService.TRANSIENT_GRACE_MS = 30;
  try {
    const persistent = await deployWith(outage, Infinity);
    assert.equal(persistent.status, "stopped", "an outage past the grace fails the app");
    assert.match(persistent.error, /503/);
    assert.ok(persistent.polls > 1);
  } finally {
    HostingService.TRANSIENT_GRACE_MS = grace;
  }

  const quota = await deployWith("Freestyle: LIMIT_EXCEEDED: allowance for vms has been used", Infinity);
  assert.equal(quota.status, "stopped", "quota exhaustion fails at once");
  assert.match(quota.error, /add billing/);
  assert.equal(quota.polls, 1);

  const bad = await deployWith("Freestyle POST /vms/vm-1/exec-await: 400 bad request", Infinity);
  assert.equal(bad.status, "stopped", "a real error fails at once");
  assert.match(bad.error, /400/);
  assert.equal(bad.polls, 1);
});

test("hosting is the workspace's: a teammate's deploy lands on it, only owners and admins log in, and leaving revokes the logins at once", async () => {
  const provider = fakeDirect();
  const w = await world({ provider, config: { ...CONFIG, gatewayEndpoint: "", gatewayPublicKey: "", gatewayIp: "", appsDomain: null } });
  try {
    const { call, dev } = w;
    const [ws] = (await call(dev, "list_workspaces")).data;
    const { user: benUser } = await w.store.createUser("Ben", ["developer"]);
    const { user: memUser } = await w.store.createUser("Mem", ["developer"]);
    const ben = await w.connectWith(benUser);
    const mem = await w.connectWith(memUser);
    await w.store.db.query("INSERT INTO financial_products.workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member')", [ws.id, benUser.id, memUser.id]);
    // Members don't turn hosting on; owners and admins do, for the workspace.
    assert.match((await call(mem, "request_hosting", { workspace_id: ws.id })).data.error, /owners and admins/);
    const tenant = (await call(dev, "request_hosting", { workspace_id: ws.id })).data;
    assert.equal(tenant.workspace_id, ws.id);
    assert.equal(tenant.developer_id, null, "nobody's own tenant");
    // Ben deploys a teammate's verified build through his own approved connection.
    await w.store.db.query("INSERT INTO financial_products.repo_connections (developer_id, repository, approval) VALUES ($1, 'dev/saver', 'approved')", [benUser.id]);
    const deployed = (await call(ben, "deploy_app", { app_id: w.app.id, build_id: await w.build("succeeded") })).data;
    assert.equal(deployed.tenant_id, tenant.id, "on the workspace's hosting, not Ben's");
    assert.equal(deployed.deployed_by, benUser.id);
    await w.hosting.pending;
    // Logins: owners and admins only.
    assert.match((await call(mem, "vm_access", { workspace_id: ws.id })).data.error, /owners and admins/);
    const login = (await call(ben, "vm_access", { workspace_id: ws.id })).data;
    assert.ok(login.logins?.length, JSON.stringify(login));
    const identity = (await w.store.db.query("SELECT access_identity FROM financial_products.hosting_tenants WHERE id = $1", [tenant.id])).rows[0].access_identity;
    assert.ok(identity);
    // The provider is down when Ben is removed: the login stays on record and the offboarding stays pending.
    const realRevoke = provider.revokeAccess;
    provider.revokeAccess = async () => {
      throw new Error("provider down");
    };
    const removed = (await call(dev, "remove_workspace_member", { workspace_id: ws.id, user_id: benUser.id })).data;
    assert.equal(removed.access_cut.vm_logins_revoked, 0);
    assert.match(removed.access_cut.pending.join(" "), /VM login\(s\) not revoked yet/);
    assert.equal((await w.store.db.query("SELECT access_identity FROM financial_products.hosting_tenants WHERE id = $1", [tenant.id])).rows[0].access_identity, identity);
    // Once it's back, an admin's retry (or the worker's) finishes it.
    provider.revokeAccess = realRevoke;
    const { user: adminUser } = await w.store.createUser("Ada", ["admin"]);
    const retried = (await call(await w.connectWith(adminUser), "retry_offboard", { workspace_id: ws.id })).data.retried;
    assert.equal(retried[0].vm_logins_revoked, 1);
    assert.ok(provider.calls.some(([c, id]) => c === "revoke" && id === identity), "the identity revoked at the provider");
    assert.equal((await w.store.db.query("SELECT count(*)::int AS n FROM financial_products.workspace_offboards WHERE completed_at IS NULL")).rows[0].n, 0);
    // The app's runtime key is the workspace's: the deployer leaving doesn't stop the app.
    const runtimeKeys = (await w.store.db.query("SELECT status, created_by FROM financial_products.api_keys WHERE app_id = $1 AND label = 'hosted runtime'", [w.app.id])).rows;
    assert.deepEqual(runtimeKeys, [{ status: "active", created_by: null }]);
    assert.match((await call(ben, "vm_access", { workspace_id: ws.id })).data.error, /No workspace of yours/);
    assert.match((await call(ben, "app_logs", { app_id: w.app.id })).data.error, /No app of yours/);
    // The app keeps running for the team.
    assert.equal((await call(dev, "hosting_status", { workspace_id: ws.id })).data.apps.length, 1);
    // Demoting an admin to member ends their VM logins too.
    const { user: carlUser } = await w.store.createUser("Carl", ["developer"]);
    await w.store.db.query("INSERT INTO financial_products.workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'admin')", [ws.id, carlUser.id]);
    const carl = await w.connectWith(carlUser);
    assert.ok((await call(carl, "vm_access", { workspace_id: ws.id })).data.logins?.length);
    const carlsIdentity = (await w.store.db.query("SELECT access_identity FROM financial_products.hosting_tenants WHERE id = $1", [tenant.id])).rows[0].access_identity;
    await call(dev, "change_member_role", { workspace_id: ws.id, user_id: carlUser.id, role: "member" });
    assert.ok(provider.calls.some(([c, id]) => c === "revoke" && id === carlsIdentity));
    assert.match((await call(carl, "vm_access", { workspace_id: ws.id })).data.error, /owners and admins/);
  } finally {
    w.close();
  }
});

test("a retry never takes back what was granted after: someone removed while the provider was down, then let back in, keeps their new access", async () => {
  const provider = fakeDirect();
  const w = await world({ provider, config: { ...CONFIG, gatewayEndpoint: "", gatewayPublicKey: "", gatewayIp: "", appsDomain: null } });
  try {
    const { call, dev } = w;
    const [ws] = (await call(dev, "list_workspaces")).data;
    const { user: benUser } = await w.store.createUser("Ben", ["developer"]);
    await w.store.db.query("UPDATE financial_products.users SET email = 'ben@example.com' WHERE id = $1", [benUser.id]);
    const ben = await w.connectWith({ ...benUser, email: "ben@example.com" });
    await w.store.db.query("INSERT INTO financial_products.workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'admin')", [ws.id, benUser.id]);
    await call(dev, "request_hosting", { workspace_id: ws.id });
    await w.store.db.query("INSERT INTO financial_products.repo_connections (developer_id, repository, approval) VALUES ($1, 'dev/saver', 'approved')", [benUser.id]);
    await call(ben, "deploy_app", { app_id: w.app.id, build_id: await w.build("succeeded") });
    await w.hosting.pending;
    assert.ok((await call(ben, "vm_access", { workspace_id: ws.id })).data.logins?.length);
    const oldIdentity = (await w.store.db.query("SELECT access_identity FROM financial_products.hosting_tenants WHERE workspace_id = $1", [ws.id])).rows[0].access_identity;
    // Removed while the provider is down: his old login can't be revoked yet.
    const real = provider.revokeAccess;
    provider.revokeAccess = async () => {
      throw new Error("provider down");
    };
    assert.match((await call(dev, "remove_workspace_member", { workspace_id: ws.id, user_id: benUser.id })).data.access_cut.pending.join(" "), /VM login/);
    // Let back in: a new login, a key and an invite of his own.
    await w.store.db.query("INSERT INTO financial_products.workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'admin')", [ws.id, benUser.id]);
    // The provider is back by the time he asks for a login (a new one is only given once the last one ends).
    provider.revokeAccess = real;
    assert.ok((await call(ben, "vm_access", { workspace_id: ws.id })).data.logins?.length);
    const newIdentity = (await w.store.db.query("SELECT access_identity FROM financial_products.hosting_tenants WHERE workspace_id = $1", [ws.id])).rows[0].access_identity;
    const key = (await call(ben, "create_api_key", { app_id: w.app.id, environment: "sandbox", label: "mine" })).data;
    const invite = (await call(ben, "invite_to_workspace", { workspace_id: ws.id, email: "friend@example.com" })).data;
    // The provider's back; the retry runs.
    provider.revokeAccess = real;
    const { user: adminUser } = await w.store.createUser("Ada", ["admin"]);
    const [r] = (await call(await w.connectWith(adminUser), "retry_offboard", { workspace_id: ws.id })).data.retried;
    assert.equal(r.superseded, true);
    assert.equal((await w.store.db.query("SELECT access_identity FROM financial_products.hosting_tenants WHERE workspace_id = $1", [ws.id])).rows[0].access_identity, newIdentity);
    assert.ok(!provider.calls.some(([c, id]) => c === "revoke" && id === newIdentity), "his new login is untouched");
    assert.equal((await w.store.getApiKey(key.id)).status, "active");
    assert.equal((await w.store.db.query("SELECT revoked_at FROM financial_products.workspace_invites WHERE id = $1", [invite.id])).rows[0].revoked_at, null);
    assert.equal((await w.store.db.query("SELECT status FROM financial_products.workspace_offboards WHERE user_id = $1", [benUser.id])).rows[0].status, "superseded");
  } finally {
    w.close();
  }
});

// An admin of the workspace with a deployed app and a VM login of their own, for the offboarding tests below.
async function adminWithLogin(w, provider) {
  const { call, dev } = w;
  const [ws] = (await call(dev, "list_workspaces")).data;
  const { user: benUser } = await w.store.createUser("Ben", ["developer"]);
  await w.store.db.query("UPDATE financial_products.users SET email = 'ben@example.com' WHERE id = $1", [benUser.id]);
  const ben = await w.connectWith({ ...benUser, email: "ben@example.com" });
  await w.store.db.query("INSERT INTO financial_products.workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'admin')", [ws.id, benUser.id]);
  await call(dev, "request_hosting", { workspace_id: ws.id });
  await w.store.db.query("INSERT INTO financial_products.repo_connections (developer_id, repository, approval) VALUES ($1, 'dev/saver', 'approved')", [benUser.id]);
  await call(ben, "deploy_app", { app_id: w.app.id, build_id: await w.build("succeeded") });
  await w.hosting.pending;
  assert.ok((await call(ben, "vm_access", { workspace_id: ws.id })).data.logins?.length);
  const identity = (await w.store.db.query("SELECT access_identity FROM financial_products.hosting_tenants WHERE workspace_id = $1", [ws.id])).rows[0].access_identity;
  const { user: adminUser } = await w.store.createUser("Ada", ["admin"]);
  const ada = await w.connectWith(adminUser);
  return { ws, ben, benUser, identity, retry: async () => (await call(ada, "retry_offboard", { workspace_id: ws.id })).data.retried };
}
const DIRECT = { ...CONFIG, gatewayEndpoint: "", gatewayPublicKey: "", gatewayIp: "", appsDomain: null };

test("an admin removed while the provider is down and let back in as a member: their admin-era VM login still goes, what they made since stays", async () => {
  const provider = fakeDirect();
  const w = await world({ provider, config: DIRECT });
  try {
    const { call, dev } = w;
    const { ws, ben, benUser, identity, retry } = await adminWithLogin(w, provider);
    const real = provider.revokeAccess;
    provider.revokeAccess = async () => {
      throw new Error("provider down");
    };
    await call(dev, "remove_workspace_member", { workspace_id: ws.id, user_id: benUser.id });
    // Back, as a member only: a key and an invite of his own.
    await w.store.db.query("INSERT INTO financial_products.workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'member')", [ws.id, benUser.id]);
    const key = (await call(ben, "create_api_key", { app_id: w.app.id, environment: "sandbox", label: "mine" })).data;
    const invite = (await call(ben, "invite_to_workspace", { workspace_id: ws.id, email: "friend@example.com" })).data;
    provider.revokeAccess = real;
    const [r] = await retry();
    assert.equal(r.status, "done");
    assert.equal(r.vm_logins_revoked, 1);
    assert.ok(provider.calls.some(([c, id]) => c === "revoke" && id === identity), "the admin-era login is revoked");
    assert.equal((await w.store.getApiKey(key.id)).status, "active");
    assert.equal((await w.store.db.query("SELECT revoked_at FROM financial_products.workspace_invites WHERE id = $1", [invite.id])).rows[0].revoked_at, null);
  } finally {
    w.close();
  }
});

test("if whose VM logins they are can't be read when someone leaves, the VM step isn't skipped: it reads them again on retry", async () => {
  const provider = fakeDirect();
  const w = await world({ provider, config: DIRECT });
  try {
    const { call, dev } = w;
    const { ws, benUser, identity, retry } = await adminWithLogin(w, provider);
    const real = w.hosting.loginsHeldBy;
    w.hosting.loginsHeldBy = async () => {
      throw new Error("database blip");
    };
    const cut = (await call(dev, "remove_workspace_member", { workspace_id: ws.id, user_id: benUser.id })).data.access_cut;
    assert.equal(cut.status, "pending");
    assert.match(cut.pending.join(" "), /vm:/);
    assert.ok(!provider.calls.some(([c, id]) => c === "revoke" && id === identity));
    w.hosting.loginsHeldBy = real;
    const [r] = await retry();
    assert.equal(r.status, "done");
    assert.equal(r.vm_logins_revoked, 1);
    assert.ok(provider.calls.some(([c, id]) => c === "revoke" && id === identity));
  } finally {
    w.close();
  }
});

test("a new VM login isn't given while the last one can't be ended", async () => {
  const provider = fakeDirect();
  const w = await world({ provider, config: DIRECT });
  try {
    const { call } = w;
    const { ws, ben, identity } = await adminWithLogin(w, provider);
    const real = provider.revokeAccess;
    provider.revokeAccess = async () => {
      throw new Error("provider down");
    };
    assert.match((await call(ben, "vm_access", { workspace_id: ws.id })).data.error, /last login couldn't be ended/);
    assert.equal((await w.store.db.query("SELECT access_identity FROM financial_products.hosting_tenants WHERE workspace_id = $1", [ws.id])).rows[0].access_identity, identity, "still on record, to be revoked");
    provider.revokeAccess = real;
    assert.ok((await call(ben, "vm_access", { workspace_id: ws.id })).data.logins?.length);
    assert.ok(provider.calls.some(([c, id]) => c === "revoke" && id === identity));
  } finally {
    w.close();
  }
});

test("Freestyle: ending a login the provider no longer has is 'already gone', not a failure; other errors still fail", async () => {
  const { FreestyleProvider } = await import("../dist/freestyle.js");
  const fetch = async (url, init) => {
    const path = url.replace("https://api.freestyle.sh/v5", "");
    if (init.method === "DELETE" && path === "/identities/idn-live") return new Response("{}", { status: 200 });
    // Freestyle's documented error body (PublicErrorBody: { code, message }) for an identity it doesn't have.
    if (init.method === "DELETE" && path === "/identities/idn-gone") return new Response(JSON.stringify({ code: "IDENTITY_NOT_FOUND", message: "no such identity in this account" }), { status: 404 });
    // Other 404s: a route that doesn't exist (wrong base, retired version), an empty reply, another code.
    if (path === "/identities/idn-html") return new Response("<html>Not Found</html>", { status: 404 });
    if (path === "/identities/idn-empty") return new Response("", { status: 404 });
    if (path === "/identities/idn-other") return new Response(JSON.stringify({ code: "NOT_FOUND", message: "route not found" }), { status: 404 });
    if (path === "/identities/idn-loose") return new Response(JSON.stringify({ error: "IdentityNotFound" }), { status: 404 });
    return new Response("upstream error", { status: 502 });
  };
  const p = new FreestyleProvider("fs_key", { fetch });
  assert.deepEqual(await p.revokeAccess("idn-live"), {});
  assert.deepEqual(await p.revokeAccess("idn-gone"), { alreadyGone: true });
  for (const id of ["idn-html", "idn-empty", "idn-other", "idn-loose"]) await assert.rejects(p.revokeAccess(id), /404/, id);
  await assert.rejects(p.revokeAccess("idn-broken"), /502/);
});

test("a login the provider no longer has never locks anyone out: vm_access clears the stale record, and an offboarding's VM step completes", async () => {
  const provider = fakeDirect();
  // Like Freestyle: an identity it doesn't have is already gone.
  const live = new Set();
  const grant = provider.grantAccess.bind(provider);
  provider.grantAccess = async (...a) => {
    const g = await grant(...a);
    live.add(g.identity);
    return g;
  };
  provider.revokeAccess = async (identity) => {
    provider.calls.push(["revoke", identity]);
    return live.delete(identity) ? {} : { alreadyGone: true };
  };
  const w = await world({ provider, config: DIRECT });
  try {
    const { call, dev } = w;
    const { ws, ben, benUser, identity, retry } = await adminWithLogin(w, provider);
    // Deleted in the provider's dashboard: the record still names it.
    live.delete(identity);
    const login = (await call(ben, "vm_access", { workspace_id: ws.id })).data;
    assert.ok(login.logins?.length, JSON.stringify(login));
    const now = (await w.store.db.query("SELECT access_identity FROM financial_products.hosting_tenants WHERE workspace_id = $1", [ws.id])).rows[0].access_identity;
    assert.notEqual(now, identity, "the stale record is replaced");
    // The new one vanishes too (an earlier revoke whose answer was lost); Ben is removed: the VM step still completes.
    live.delete(now);
    const cut = (await call(dev, "remove_workspace_member", { workspace_id: ws.id, user_id: benUser.id })).data.access_cut;
    assert.equal(cut.status, "done");
    assert.equal(cut.vm_logins_revoked, 1);
    assert.equal((await w.store.db.query("SELECT access_identity FROM financial_products.hosting_tenants WHERE workspace_id = $1", [ws.id])).rows[0].access_identity, null);
    assert.deepEqual(await retry(), [], "nothing left to retry");
  } finally {
    w.close();
  }
});

test("an app in Production: only owners and admins change what is online or run commands in it, and a build goes online only if the production checks about the build pass for it", async () => {
  const provider = fakeDirect();
  const w = await world({ provider, config: DIRECT });
  try {
    const { call, dev } = w;
    const db = w.store.db;
    // What the builds service keeps on a build, which the production checks read (the stand-in table has only the basics).
    await db.exec(
      `ALTER TABLE financial_products.build_runs ADD COLUMN IF NOT EXISTS maxwell jsonb, ADD COLUMN IF NOT EXISTS solana boolean DEFAULT false, ADD COLUMN IF NOT EXISTS source_sha256 text DEFAULT 'abab',
         ADD COLUMN IF NOT EXISTS error text, ADD COLUMN IF NOT EXISTS finished_at timestamptz, ADD COLUMN IF NOT EXISTS created_at timestamptz DEFAULT clock_timestamp(), ADD COLUMN IF NOT EXISTS updated_at timestamptz DEFAULT clock_timestamp()`,
    );
    const build = async (maxwell, solana = false, { reviewed = true } = {}) => {
      const id = await w.build("succeeded", undefined, { reviewed });
      await db.query("UPDATE financial_products.build_runs SET maxwell = $2, solana = $3 WHERE id = $1", [id, maxwell ? JSON.stringify(maxwell) : null, solana]);
      return id;
    };
    const CLEAN = { counts: { critical: 0, high: 0, medium: 1, low: 2 } };
    const online = async () => (await db.query("SELECT build_id::text AS build_id FROM financial_products.hosted_apps WHERE app_id = $1", [w.app.id])).rows[0]?.build_id ?? null;
    const setStage = (stage) => db.query("INSERT INTO financial_products.app_promotions (app_id, stage) VALUES ($1, $2) ON CONFLICT (app_id) DO UPDATE SET stage = EXCLUDED.stage", [w.app.id, stage]);
    const refusals = async () => (await db.query("SELECT action, actor_id::text AS actor_id, details FROM financial_products.audit_log WHERE action LIKE '%\\_refused' ORDER BY created_at")).rows;

    const [ws] = (await call(dev, "list_workspaces")).data;
    const { user: benUser } = await w.store.createUser("Ben", ["developer"]);
    const { user: memUser } = await w.store.createUser("Mem", ["developer"]);
    const ben = await w.connectWith(benUser);
    const mem = await w.connectWith(memUser);
    await db.query("INSERT INTO financial_products.workspace_members (workspace_id, user_id, role) VALUES ($1, $2, 'admin'), ($1, $3, 'member')", [ws.id, benUser.id, memUser.id]);
    await db.query("INSERT INTO financial_products.repo_connections (developer_id, repository, approval) VALUES ($1, 'dev/saver', 'approved'), ($2, 'dev/saver', 'approved')", [benUser.id, memUser.id]);
    await call(dev, "request_hosting", { workspace_id: ws.id });

    // Idea and Staging are unchanged: any member puts a build online, takes it offline, and nothing reads the audit.
    const first = await build(null);
    for (const stage of ["idea", "staging"]) {
      await setStage(stage);
      const d = await call(mem, "deploy_app", { app_id: w.app.id, build_id: first });
      assert.equal(d.isError, false, `${stage}: ${JSON.stringify(d.data)}`);
      await w.hosting.pending;
      // A build with a critical finding isn't held back here either: that is promotion's to catch, as before.
      const flawed = await build({ counts: { critical: 1, high: 0 } });
      assert.equal((await call(mem, "deploy_app", { app_id: w.app.id, build_id: flawed })).isError, false, stage);
      await w.hosting.pending;
      for (const [tool, args] of [["restart_app", {}], ["app_run", { command: "true", timeout_seconds: 1 }]])
        assert.doesNotMatch(JSON.stringify((await call(mem, tool, { app_id: w.app.id, ...args })).data), /owners and admins/, `${stage}: ${tool}`);
      assert.equal((await call(mem, "undeploy_app", { app_id: w.app.id })).data.hosted, false, stage);
    }
    assert.deepEqual(await refusals(), [], "nothing was refused before Production");
    assert.equal((await call(mem, "deploy_app", { app_id: w.app.id, build_id: first })).isError, false);
    await w.hosting.pending;
    assert.equal(await online(), first);

    // Production: a member is refused each of them, plainly, and told who can.
    await setStage("production");
    const good = await build(CLEAN);
    for (const [tool, args, what] of [
      ["deploy_app", { build_id: good }, /put a build online/],
      ["undeploy_app", {}, /take it offline/],
      ["restart_app", {}, /restart it/],
      ["app_run", { command: "cat /proc/self/environ" }, /run commands in it/],
    ]) {
      const r = await call(mem, tool, { app_id: w.app.id, ...args });
      assert.equal(r.isError, true, tool);
      assert.match(r.data.error, /^This app is in Production: only its workspace's owners and admins /, tool);
      assert.match(r.data.error, what, tool);
      assert.match(r.data.error, /Ask one of them\. In Idea and Staging any member of the workspace can\./, tool);
    }
    assert.equal(await online(), first, "what is online didn't change");
    // Each refused attempt is in the audit trail, with who and why, never the command.
    const refused = await refusals();
    assert.deepEqual(refused.map((r) => r.action), ["deploy_app_refused", "undeploy_app_refused", "app_restart_refused", "app_exec_refused"]);
    for (const r of refused) {
      assert.equal(r.actor_id, memUser.id);
      assert.equal(r.details.reason, "production_needs_owner_or_admin");
      assert.ok(!JSON.stringify(r.details).includes("environ"), "the command isn't recorded");
    }
    // Reading stays every member's.
    assert.equal((await call(mem, "hosting_status", { workspace_id: ws.id })).data.apps.length, 1);
    assert.doesNotMatch(JSON.stringify((await call(mem, "app_logs", { app_id: w.app.id })).data), /owners and admins/);

    // An owner, with a build whose independent audit found a critical issue: refused, in promotion's words; the
    // build online stays.
    const critical = await build({ counts: { critical: 1, high: 0, medium: 0, low: 0 } });
    const r = await call(dev, "deploy_app", { app_id: w.app.id, build_id: critical });
    assert.equal(r.isError, true);
    assert.match(r.data.error, /this app is in Production, where a build goes online only if it passes the production checks about the build/);
    assert.match(r.data.error, /Independent audit passed: 1 critical or high finding\(s\) in the independent audit/);
    assert.match(r.data.error, /No open blocking audit findings: 1 critical or high finding\(s\)/);
    assert.equal(await online(), first);
    const last = (await refusals()).at(-1);
    assert.deepEqual([last.action, last.actor_id, last.details.reason, last.details.build_id, last.details.failing], ["deploy_app_refused", w.devUser.id, "production_checks", critical, ["audit_passed", "audit_findings"]]);
    // So is an admin; and a build that isn't this app's.
    assert.match((await call(ben, "deploy_app", { app_id: w.app.id, build_id: critical })).data.error, /Independent audit passed: 1 critical/);
    const stray = await build(CLEAN);
    await db.query("UPDATE financial_products.build_runs SET app_id = NULL WHERE id = $1", [stray]);
    assert.match((await call(dev, "deploy_app", { app_id: w.app.id, build_id: stray })).data.error, /isn't a build of this app that passed Mynt's verification/);
    assert.equal(await online(), first);

    // A build with no production code review of its own: refused, though an earlier build of the app has one. A
    // review that is still running, or that didn't finish, stops it too, with its reason.
    const unreviewed = await build(CLEAN, false, { reviewed: false });
    const noReview = await call(dev, "deploy_app", { app_id: w.app.id, build_id: unreviewed });
    assert.equal(noReview.isError, true);
    assert.match(noReview.data.error, new RegExp(`Production code review passed: No production code review of build ${unreviewed.slice(0, 8)} yet: an owner or admin of the workspace requests one.* \\(request_production_review\\)`));
    assert.deepEqual((await refusals()).at(-1).details.failing, ["production_code_review"]);
    const review = (status, extra = {}) =>
      db.query(
        `INSERT INTO financial_products.production_reviews (id, app_id, build_id, status, workflows, minutes, cap_usd, model, reason, next_step, started_at, created_at)
         VALUES (gen_random_uuid(), $1, $2, $3, '{execute-scr}', 180, 60, 'claude-sonnet-5-5', $4, $5, now(), clock_timestamp())`,
        [w.app.id, unreviewed, status, extra.reason ?? null, extra.next_step ?? null],
      );
    await review("running");
    assert.match((await call(dev, "deploy_app", { app_id: w.app.id, build_id: unreviewed })).data.error, /Production code review passed: Mynt's code review of build [0-9a-f]{8} is running/);
    await db.query("UPDATE financial_products.production_reviews SET status = 'incomplete', reason = $2, next_step = $3 WHERE build_id = $1", [unreviewed, "The review ran out of time (180 min) before it finished", "Ask a Mynt admin to raise PRODUCTION_REVIEW_MINUTES, then request the review again."]);
    assert.match((await call(dev, "deploy_app", { app_id: w.app.id, build_id: unreviewed })).data.error, /Production code review passed: The review ran out of time \(180 min\) before it finished\. Ask a Mynt admin to raise PRODUCTION_REVIEW_MINUTES/);
    assert.equal(await online(), first);
    // Complete, it goes online.
    await db.query("UPDATE financial_products.production_reviews SET status = 'complete', reason = NULL, next_step = NULL, finished_at = now(), report = $2 WHERE build_id = $1", [unreviewed, JSON.stringify({ complete: true, counts: { critical: 0, high: 0, medium: 0, low: 0 }, workflows_run: ["execute-scr"] })]);
    assert.equal((await call(dev, "deploy_app", { app_id: w.app.id, build_id: unreviewed })).isError, false);
    await w.hosting.pending;
    assert.equal(await online(), unreviewed);

    // A build that passes them goes online for an owner, and for an admin.
    const ok = await call(dev, "deploy_app", { app_id: w.app.id, build_id: good });
    assert.equal(ok.isError, false, JSON.stringify(ok.data));
    await w.hosting.pending;
    assert.equal(await online(), good);
    const next = await build(CLEAN);
    assert.equal((await call(ben, "deploy_app", { app_id: w.app.id, build_id: next })).isError, false);
    await w.hosting.pending;
    assert.equal(await online(), next);
    // A build no independent audit ran on only warns in promotion (the app moves no value), so it isn't refused here.
    const unaudited = await build(null);
    assert.equal((await call(dev, "deploy_app", { app_id: w.app.id, build_id: unaudited })).isError, false);
    await w.hosting.pending;
    for (const [tool, args] of [["restart_app", {}], ["app_run", { command: "true", timeout_seconds: 1 }]])
      assert.doesNotMatch(JSON.stringify((await call(ben, tool, { app_id: w.app.id, ...args })).data), /owners and admins/, tool);

    // An app that moves value (its build carries Solana programs): the build also needs a Mynt admin's sign-off, for
    // that very build, and the independent audit. In Production it is asked before the build is online.
    const bare = await build(null, true);
    const strict = (await call(dev, "deploy_app", { app_id: w.app.id, build_id: bare })).data.error;
    assert.match(strict, /Independent audit passed: No independent audit ran on this build/);
    assert.match(strict, /Mynt admin sign-off: Needed because the app has Solana programs \(request_promotion_signoff\)/);
    const valued = await build(CLEAN, true);
    assert.match((await call(dev, "deploy_app", { app_id: w.app.id, build_id: valued })).data.error, /^Build [0-9a-f]{8} can't go online[\s\S]*Mynt admin sign-off: Needed because the app has Solana programs/);
    assert.match((await call(mem, "request_promotion_signoff", { app_id: w.app.id })).data.error, /owners and admins/);
    const asked = await call(dev, "request_promotion_signoff", { app_id: w.app.id });
    assert.equal(asked.isError, false, JSON.stringify(asked.data));
    assert.equal(asked.data.signoff.build_id, valued);
    // Asked, not decided: pending stops it like a failure.
    assert.match((await call(dev, "deploy_app", { app_id: w.app.id, build_id: valued })).data.error, /Mynt admin sign-off: .*waiting for a Mynt admin/);
    const { user: adminUser } = await w.store.createUser("Ada", ["admin"]);
    const decided = await call(await w.connectWith(adminUser), "decide_promotion_signoff", { id: asked.data.signoff.id, approve: true });
    assert.equal(decided.isError, false, JSON.stringify(decided.data));
    assert.equal(await online(), unaudited, "nothing went online meanwhile");
    assert.equal((await call(dev, "deploy_app", { app_id: w.app.id, build_id: valued })).isError, false);
    await w.hosting.pending;
    assert.equal(await online(), valued);

    // Taking it offline: an owner or admin.
    assert.equal((await call(ben, "undeploy_app", { app_id: w.app.id })).data.hosted, false);
  } finally {
    w.close();
  }
});

// ---- build once, deploy by digest: a Mynt with an image store runs releases and never builds on a machine ----

// A direct-hosting world that keeps images: the store is in memory, signing is the local confidential host's, and
// each deploy job runs Mynt's own deploy script for real on a stand-in machine (release-standins.js).
async function releaseWorld() {
  process.env.MYNT_VAULT_KEY ??= randomBytes(32).toString("base64");
  const { LocalConfidentialHost } = await import("../dist/confidential/local.js");
  const { BUILD_RELEASES_DDL, getRelease } = await import("../dist/build-releases.js");
  const { giveRelease, memoryImageStore, releaseMachine, runJobsOn } = await import("./release-standins.js");
  const { installReleaseSigner, releaseKey } = await import("../dist/release.js");
  const store = memoryImageStore();
  const machine = releaseMachine(store);
  const provider = runJobsOn(fakeDirect(), machine);
  const w = await world({ provider, config: { ...CONFIG, gatewayEndpoint: "", gatewayPublicKey: "", gatewayIp: "", appsDomain: null } });
  const host = new LocalConfidentialHost();
  await w.store.db.exec(BUILD_RELEASES_DDL);
  w.hosting.confidential = host;
  w.hosting.imageStore = () => store;
  installReleaseSigner(host);
  // Nothing may be read from the repository for a release: the stand-in for GitHub refuses to be asked.
  w.hosting.githubFetch = async () => assert.fail("a release deploy read the repository");
  const released = async (sha, opts = {}) => {
    const id = await w.build("succeeded", sha);
    const report = await giveRelease(w.store.db, store, host, id, { appId: w.app.id, ...opts });
    return { id, report };
  };
  const online = async () => (await w.call(w.dev, "hosting_status")).data.apps[0];
  return { ...w, provider, machine, images: store, host, key: await releaseKey(host), released, online, getRelease: (id) => getRelease(w.store.db, id), close: () => (machine.cleanup(), installReleaseSigner(null), w.close()) };
}
const BUILD_HOSTS = ["api.github.com", "codeload.github.com", "registry-1.docker.io", "auth.docker.io", "registry.npmjs.org", "pypi.org"];

test("an app goes online from its release: the machine builds nothing, checks Mynt's signature and each digest, and reaches the image store only while it deploys", async () => {
  const w = await releaseWorld();
  try {
    const { call, dev, provider } = w;
    await call(dev, "request_hosting");
    const { id, report } = await w.released("a".repeat(40));
    const deployed = (await call(dev, "deploy_app", { app_id: w.app.id, build_id: id })).data;
    assert.equal(deployed.status, "deploying", JSON.stringify(deployed));
    // What the developer is told: where the images come from and their digests; never a link to the store.
    assert.match(deployed.release.from, /^Mynt's image store: the machine checks Mynt's signature and each image's sha256 before it starts anything$/);
    assert.deepEqual(deployed.release.images, report.images.map((i) => ({ service: i.service, image_digest: i.image_id, archive_sha256: i.archive.sha256 })));
    assert.ok(!JSON.stringify(deployed).includes("X-Amz") && !JSON.stringify(deployed).includes("images.example"));
    assert.ok(!deployed.egress.some((h) => BUILD_HOSTS.includes(h)), "no build hosts: nothing is built or pulled");
    await w.hosting.pending;

    // The job: Mynt's release script, with the signed manifest, the signature, the public key and one link per archive.
    const job = provider.lastJob;
    assert.ok(!("SOURCE_TOKEN" in job) && !("SOURCE_URL" in job) && !("SHA" in job), "no source, and no token for it");
    assert.ok(!/docker (compose .*)?build|--build\b|git |tarball/.test(job.JOB_SCRIPT.replace("--no-build", "")), "the script builds nothing");
    const release = await w.getRelease(id);
    assert.equal(job.RELEASE_MANIFEST, release.manifest);
    assert.equal(job.RELEASE_SIGNATURE, release.manifest_signature.signature);
    assert.equal(job.RELEASE_PUBLIC_KEY, w.key.pem);
    assert.equal(job.MYNT_API_KEY, "mynt_test_injected_at_edge", "the app's key is still added at the edge, never on the machine");
    const lines = job.RELEASE_IMAGES.split("\n").map((l) => l.split(" "));
    assert.deepEqual(lines.map(([sum, file, tag]) => [sum, file, tag]), report.images.map((i) => [i.archive.sha256, i.archive.file, `mynt-release/${i.name}:${i.archive.sha256.slice(0, 16)}`]));
    // Each link is to one archive of this release, and stops working in twenty minutes.
    assert.deepEqual(w.images.links.map((l) => [l.key, l.ttlSeconds]), report.images.map((i) => [`images/sha256/${i.archive.sha256}.tar.gz`, 1200]));
    // The Compose file the machine runs is the verified one, pointed at the loaded images: never built, never pulled.
    const compose = JSON.parse(job.COMPOSE_TEXT);
    assert.deepEqual(Object.fromEntries(Object.entries(compose.services).map(([name, s]) => [name, [s.image, s.pull_policy, "build" in s]])), {
      api: [`mynt-release/api:${report.images[0].archive.sha256.slice(0, 16)}`, "never", false],
      web: [`mynt-release/web:${report.images[1].archive.sha256.slice(0, 16)}`, "never", false],
    });
    assert.equal(compose.services.api.environment.MYNT_API_KEY, "${MYNT_API_KEY:-}", "the app's own settings are as its Compose file wrote them");

    // The machine really ran it: openssl verified the signature, each archive was hashed, loaded and tagged, then started.
    const run = w.machine.runs.at(-1);
    assert.equal(run.status, 0, run.output);
    assert.match(run.output, /^verified Mynt's signature on the release manifest$/m);
    assert.equal(run.calls.filter((c) => c.startsWith("curl ")).length, 2);
    assert.equal(run.calls.filter((c) => c.startsWith("docker load")).length, 2);
    assert.ok(run.calls.some((c) => /^docker compose -p mynt-app-[0-9a-f]{8} .* up -d --no-build --pull never /.test(c)));
    assert.ok(!run.calls.some((c) => /^docker (build|pull)\b/.test(c)));

    // Egress: the image store's host only while the deploy ran; afterwards Mynt and the products' hosts, nothing else.
    const vm = `vm-mynt-a-${w.app.id.slice(0, 8)}`;
    const history = provider.egressHistory.filter(([v]) => v === vm).map(([, hosts]) => hosts);
    assert.ok(history.some((hosts) => hosts.includes("images.example")), "allowed during the deploy");
    assert.deepEqual(provider.egress.get(vm), ["bank.example.com"], "and dropped when it ended");
    assert.ok(!history.flat().some((h) => BUILD_HOSTS.includes(h)));

    // What is online, by digest, as the machine reported it.
    const app = await w.online();
    assert.equal(app.status, "running");
    assert.deepEqual([app.online.from, app.online.build_id, app.online.release_key_id], ["image_store", id, w.key.key_id]);
    assert.ok(Date.parse(app.online.signature_verified_on_machine_at) > 0);
    assert.deepEqual(app.online.images.map((i) => [i.service, i.image_digest, i.archive_sha256, i.archive_bytes]), report.images.map((i) => [i.service, i.image_id, i.archive.sha256, i.archive.size]));
    for (const i of app.online.images) assert.match(i.loaded_image_id, /^sha256:[0-9a-f]{64}$/);
    assert.equal(app.rollback_to, null);
    assert.ok(!("release" in app), "the raw record isn't shown");
    const audit = (await w.store.db.query("SELECT details FROM financial_products.audit_log WHERE action = 'deploy_app' ORDER BY created_at DESC LIMIT 1")).rows[0].details;
    assert.deepEqual(audit.release, report.images.map((i) => ({ service: i.service, archive_sha256: i.archive.sha256 })));
  } finally {
    w.close();
  }
});

test("a release that doesn't verify never starts: a swapped archive is refused on the machine, an altered record or an unreleased build before any machine is asked", async () => {
  const w = await releaseWorld();
  try {
    const { call, dev, provider } = w;
    await call(dev, "request_hosting");
    const first = await w.released("a".repeat(40));
    await call(dev, "deploy_app", { app_id: w.app.id, build_id: first.id });
    await w.hosting.pending;
    assert.equal((await w.online()).status, "running");
    const routes = new Map(provider.routes);

    // The archive in the store is no longer the bytes Mynt signed for: the machine fetches it, hashes it and refuses.
    const next = await w.released("b".repeat(40), { seed: "next" });
    const webKey = `images/sha256/${next.report.images[1].archive.sha256}.tar.gz`;
    w.images.objects.set(webKey, { bytes: Buffer.from("not the image Mynt verified"), at: new Date() });
    await call(dev, "deploy_app", { app_id: w.app.id, build_id: next.id });
    await w.hosting.pending;
    const run = w.machine.runs.at(-1);
    assert.equal(run.status, 43, run.output);
    assert.ok(!run.calls.some((c) => /^docker (compose|run|rm)\b/.test(c)), "nothing was stopped or started");
    const refused = await w.online();
    assert.equal(refused.status, "stopped");
    assert.match(refused.error, /^The machine refused the release and started nothing: web\.tar\.gz hashes to [0-9a-f]{64}, not the [0-9a-f]{64} the signed manifest lists$/);
    assert.ok(!refused.error.includes("X-Amz"), "no link in what is shown");
    assert.deepEqual(new Map(provider.routes), routes, "the routes are as they were");
    assert.deepEqual(provider.egress.get(`vm-mynt-a-${w.app.id.slice(0, 8)}`), ["bank.example.com"], "the store is off the allowlist again after a refusal");

    // Before any machine is asked: Mynt checks the release against its own key each time.
    const asked = provider.calls.length;
    const refusal = async (buildId) => (await call(dev, "deploy_app", { app_id: w.app.id, build_id: buildId })).data.error;
    // A build verified before Mynt kept images.
    const old = await w.build("succeeded", "c".repeat(40));
    assert.match(await refusal(old), /^Build [0-9a-f]{8} has no stored images: it was verified before Mynt built images once and kept them\. Start a new build with continue_from this build; .*The build that is online stays as it is$/);
    // A build that was signed but didn't end verified: no verification summary.
    const unreleased = await w.released("d".repeat(40), { released: false });
    assert.match(await refusal(unreleased.id), /can't go online from Mynt's image store: it has no verification summary signed by Mynt \(the build didn't end verified\)/);
    // The record was altered after signing (another image's digest written in).
    const altered = await w.released("e".repeat(40), { seed: "altered" });
    await w.store.db.query("UPDATE financial_products.build_releases SET images = jsonb_set(images, '{0,archive,sha256}', to_jsonb($2::text)) WHERE build_id = $1", [altered.id, "f".repeat(64)]);
    assert.match(await refusal(altered.id), /its manifest doesn't list the files on record; its provenance doesn't name api's archive/);
    // Its images were removed by retention.
    const removed = await w.released("9".repeat(40), { seed: "removed" });
    await w.store.db.query("UPDATE financial_products.build_releases SET collected_at = '2026-12-01', collected_reason = 'not online' WHERE build_id = $1", [removed.id]);
    assert.match(await refusal(removed.id), /its images were removed from Mynt's image store on 2026-12-01 \(not online\)\. Start a new build with continue_from this build/);
    assert.equal(provider.calls.length, asked, "no machine was asked for anything");
    const refusedRows = (await w.store.db.query("SELECT details FROM financial_products.audit_log WHERE action = 'deploy_app_refused' ORDER BY created_at")).rows.map((r) => r.details.reason);
    assert.deepEqual(refusedRows, ["release", "release", "release", "release"]);
    // And hosting itself won't build on a machine once it keeps images, whoever calls it.
    const tenant = await w.hosting.tenantOfWorkspace((await w.store.db.query("SELECT workspace_id::text AS ws FROM financial_products.apps WHERE id = $1", [w.app.id])).rows[0].ws);
    await assert.rejects(w.hosting.deploy(tenant, w.app, { id: old, repository: "dev/saver", commit_sha: "c".repeat(40) }, "k", true), /runs releases from its image store: a build goes online by its release, never by building on the machine/);
  } finally {
    w.close();
  }
});

test("rollback_deploy puts the previous build back from its stored release, without building; retention keeps it while the app is online", async () => {
  const w = await releaseWorld();
  try {
    const { call, dev, provider } = w;
    await call(dev, "request_hosting");
    assert.match((await call(dev, "rollback_deploy", { app_id: w.app.id })).data.error, /isn't hosted, so there is nothing to roll back/);
    const one = await w.released("a".repeat(40), { seed: "one" });
    await call(dev, "deploy_app", { app_id: w.app.id, build_id: one.id });
    await w.hosting.pending;
    assert.match((await call(dev, "rollback_deploy", { app_id: w.app.id })).data.error, /^No other build has been online for this app, so there is nothing to roll back to$/);
    const two = await w.released("b".repeat(40), { seed: "two" });
    await call(dev, "deploy_app", { app_id: w.app.id, build_id: two.id });
    await w.hosting.pending;
    let app = await w.online();
    assert.deepEqual([app.build_id, app.rollback_to], [two.id, one.id]);

    // Retention, with both builds long past their days: the one online and the one before it stay.
    const { collectImages } = await import("../dist/build-releases.js");
    await w.store.db.exec("ALTER TABLE financial_products.build_runs ADD COLUMN IF NOT EXISTS finished_at timestamptz; ALTER TABLE financial_products.build_runs ADD COLUMN IF NOT EXISTS updated_at timestamptz; ALTER TABLE financial_products.build_runs ADD COLUMN IF NOT EXISTS created_at timestamptz");
    await w.store.db.query("UPDATE financial_products.build_runs SET finished_at = now() - interval '90 days', updated_at = now() - interval '90 days'");
    const three = await w.released("c".repeat(40), { seed: "three" }); // newer, verified, never online
    await w.store.db.query("UPDATE financial_products.build_runs SET finished_at = now(), updated_at = now() WHERE id = $1", [three.id]);
    assert.deepEqual((await collectImages(w.store.db, w.images, { keepDays: 14 })).releases_collected, []);

    const links = w.images.links.length;
    const back = (await call(dev, "rollback_deploy", { app_id: w.app.id })).data;
    assert.deepEqual([back.build_id, back.rolled_back_from, back.status], [one.id, two.id, "deploying"], JSON.stringify(back));
    assert.deepEqual(back.release.images.map((i) => i.archive_sha256), one.report.images.map((i) => i.archive.sha256));
    await w.hosting.pending;
    // The same archives Mynt stored for that build, fetched and verified again; nothing built.
    assert.equal(provider.lastJob.RELEASE_MANIFEST, (await w.getRelease(one.id)).manifest);
    assert.deepEqual(w.images.links.slice(links).map((l) => l.key), one.report.images.map((i) => `images/sha256/${i.archive.sha256}.tar.gz`));
    const run = w.machine.runs.at(-1);
    assert.equal(run.status, 0, run.output);
    assert.ok(!run.calls.some((c) => /^docker (build|pull)\b/.test(c)));
    app = await w.online();
    assert.deepEqual([app.status, app.build_id, app.online.build_id, app.rollback_to], ["running", one.id, one.id, two.id], "rolling back again would return to the build rolled back from");
    assert.deepEqual((await w.hosting.onlineHistory(w.app.id)).map((h) => [h.build_id, h.how, h.from_image_store]), [[one.id, "deploy", true], [two.id, "deploy", true], [one.id, "deploy", true]]);
    const audit = (await w.store.db.query("SELECT action, details FROM financial_products.audit_log WHERE action = 'rollback_deploy'")).rows;
    assert.deepEqual(audit.map((a) => [a.details.build_id, a.details.from_build_id]), [[one.id, two.id]]);

    // The build to go back to has lost its images: refused, with what to do, and what is online stays.
    await w.store.db.query("UPDATE financial_products.build_releases SET collected_at = '2026-12-01', collected_reason = 'not online' WHERE build_id = $1", [two.id]);
    const stuck = (await call(dev, "rollback_deploy", { app_id: w.app.id })).data.error;
    assert.match(stuck, /its images were removed from Mynt's image store on 2026-12-01.*The build that is online stays as it is$/);
    assert.equal((await w.online()).build_id, one.id);
  } finally {
    w.close();
  }
});

test("a Compose file that needs files from the repository can't run from a release, and says which; services behind a profile are left out", async () => {
  const { releaseCompose } = await import("../dist/compose.js");
  const text = `
x-hardening: &hardening
  read_only: true
  cap_drop: ["ALL"]
services:
  api:
    <<: *hardening
    build: { context: ., dockerfile: api/Dockerfile }
    environment: { PORT: "3000", KEY: "\${MYNT_API_KEY:?set it}" }
    depends_on: { db: { condition: service_healthy }, mobile: { condition: service_started } }
    labels: { mynt.expose: "api", mynt.port: "3000" }
  db:
    image: postgres:17-alpine
    volumes: ["data:/var/lib/postgresql/data"]
  mobile:
    build: { context: ., dockerfile: mobile/Dockerfile }
    profiles: ["mobile"]
volumes: { data: {} }
`;
  const ok = releaseCompose(text, { api: "mynt-release/api:1111", db: "mynt-release/db:2222" });
  assert.deepEqual(ok.errors, []);
  const doc = JSON.parse(ok.text);
  assert.deepEqual(Object.keys(doc.services), ["api", "db"], "the profile-only service isn't started, so it isn't there");
  assert.deepEqual(doc.services.api, {
    read_only: true,
    cap_drop: ["ALL"],
    environment: { PORT: "3000", KEY: "${MYNT_API_KEY:?set it}" },
    depends_on: { db: { condition: "service_healthy" } },
    labels: { "mynt.expose": "api", "mynt.port": "3000" },
    image: "mynt-release/api:1111",
    pull_policy: "never",
  });
  // An image the app pulls is run from its stored archive too: never pulled on the machine.
  assert.deepEqual([doc.services.db.image, doc.services.db.pull_policy, doc.services.db.volumes], ["mynt-release/db:2222", "never", ["data:/var/lib/postgresql/data"]]);
  assert.deepEqual(doc.volumes, { data: {} });
  assert.deepEqual(releaseCompose(text, { api: "x" }).errors, ["db: the build's release has no image for this service"]);
  const files = releaseCompose(`services:\n  api:\n    image: x\n    env_file: .env\nconfigs:\n  c:\n    file: ./c.json\nsecrets:\n  s:\n    file: ./s.txt\n`, { api: "t" }).errors;
  assert.equal(files.length, 3);
  assert.match(files[0], /^api: env_file isn't available on Mynt's hosting \(the machine runs the verified images, without the source\): put the values under environment$/);
  assert.match(files[1], /^configs\.c: a config read from a file isn't available/);
  assert.match(files[2], /^secrets\.s: a secret read from a file isn't available/);
});

test("the gateway mode's agent verifies a release before it loads it, and its policy carries a link that expires instead of a build", async () => {
  const w = await world();
  const { LocalConfidentialHost } = await import("../dist/confidential/local.js");
  const { BUILD_RELEASES_DDL } = await import("../dist/build-releases.js");
  const { giveRelease, memoryImageStore } = await import("./release-standins.js");
  process.env.MYNT_VAULT_KEY ??= randomBytes(32).toString("base64");
  try {
    const { call, dev, api } = w;
    const images = memoryImageStore();
    const host = new LocalConfidentialHost();
    await w.store.db.exec(BUILD_RELEASES_DDL);
    w.hosting.confidential = host;
    w.hosting.imageStore = () => images;
    await call(dev, "request_hosting");
    const [, spec] = w.provider.calls.find(([c]) => c === "create");
    // The agent: signature first, then the archive's sha256 against the signed manifest, and only then docker load.
    const agent = spec.userData;
    const verifyAt = agent.indexOf("openssl pkeyutl -verify -pubin");
    assert.ok(verifyAt > 0 && verifyAt < agent.indexOf('grep -qxF "$SUM  $FILE"') && agent.indexOf('grep -qxF "$SUM  $FILE"') < agent.indexOf('docker load -i "$D/image"'));
    assert.match(agent, /refused the release of \$NAME: its signature or its archive's sha256 didn't verify/);
    assert.match(agent, /apt-get install -yq docker\.io wireguard-tools jq curl openssl/);
    const token = spec.userData.match(/\\"token\\":\\"([A-Za-z0-9_-]+)\\"/)[1];
    const reg = await api("POST", "/v1/hosting/bootstrap", null, { token, wg_public_key: WG_KEY });
    const id = await w.build("succeeded");
    const report = await giveRelease(w.store.db, images, host, id, { appId: w.app.id, services: ["app"], compose: false });
    const deployed = (await call(dev, "deploy_app", { app_id: w.app.id, build_id: id })).data;
    assert.ok(deployed.egress.includes("images.example") && !deployed.egress.includes("registry-1.docker.io"), "through the gateway's proxy: the image store, and no build hosts");
    const policy = (await api("GET", "/v1/hosting/policy", reg.body.agent_token)).body;
    const r = policy.apps[0].release;
    assert.deepEqual([r.image.file, r.image.sha256], ["app.tar.gz", report.images[0].archive.sha256]);
    assert.match(r.image.url, /^https:\/\/images\.example\/bucket\/images\/sha256\/[0-9a-f]{64}\.tar\.gz\?X-Amz-Expires=1200&/);
    assert.match(r.public_key, /^-----BEGIN PUBLIC KEY-----/);
    assert.ok(r.manifest.includes(`${report.images[0].archive.sha256}  app.tar.gz\n`));
    assert.equal((await call(dev, "hosting_status")).data.apps[0].online.from, "image_store");
  } finally {
    w.close();
  }
});
