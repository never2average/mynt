import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { BoatDevSandboxes } from "../dist/sandbox-providers/boatdev.js";
import { envFile, FreestyleSandboxes } from "../dist/sandbox-providers/freestyle.js";
import { sandboxesFromEnv } from "../dist/sandbox-providers/index.js";

// Records what the adapter asks of Freestyle; answers exec like a shell would for the protocol's commands.
function fakeFreestyle() {
  const calls = [];
  const routes = [];
  return {
    calls,
    routes,
    async call(method, path, body) {
      calls.push(["call", method, path, body]);
      if (method === "POST" && path === "/vms") return { id: "vm-1" };
      if (method === "GET") return { id: "vm-1", state: "running", totalRunSeconds: 1800 };
      return {};
    },
    async run(id, command, opts = {}) {
      calls.push(["run", id, command, opts]);
      if (command.includes("echo started")) return { exitCode: 0, stdout: "started\n", stderr: "" };
      if (command.includes(".exit ]; then")) return { exitCode: 0, stdout: "exit 7\n", stderr: "" };
      if (command.includes("MISSING")) return opts.env.MYNT_PATH.endsWith("nope") ? { exitCode: 3, stdout: "", stderr: "MISSING" } : { exitCode: 0, stdout: Buffer.from("hello").toString("base64"), stderr: "" };
      return { exitCode: 0, stdout: "v22.11.0\n", stderr: "" };
    },
    async setRoute(id, domain, port) {
      routes.push([id, domain, port]);
    },
    async deleteVm(id) {
      calls.push(["delete", id]);
    },
    async usage() {
      return { seconds: 1800 };
    },
  };
}

test("agent sandboxes: boat.dev by default, Freestyle when asked or when it's the only key", () => {
  assert.equal(sandboxesFromEnv({}), null);
  assert.ok(sandboxesFromEnv({ BOAT_API_KEY: "b" }) instanceof BoatDevSandboxes);
  assert.ok(sandboxesFromEnv({ BOAT_API_KEY: "b", FREESTYLE_API_KEY: "f" }) instanceof BoatDevSandboxes, "hosting on Freestyle doesn't move the agents");
  assert.ok(sandboxesFromEnv({ BOAT_API_KEY: "b", FREESTYLE_API_KEY: "f", SANDBOX_PROVIDER: "freestyle" }) instanceof FreestyleSandboxes);
  assert.ok(sandboxesFromEnv({ FREESTYLE_API_KEY: "f" }) instanceof FreestyleSandboxes);
  assert.equal(sandboxesFromEnv({ BOAT_API_KEY: "b", SANDBOX_PROVIDER: "freestyle" }), null, "asked for Freestyle without its key: none, not boat.dev");
});

test("Freestyle sandboxes write a workspace in a few batched commands, with big files on their own", async () => {
  const fs = fakeFreestyle();
  const sb = new FreestyleSandboxes(fs);
  const files = {};
  for (let i = 0; i < 40; i++) files[`/home/user/ws/f${i}.txt`] = "x".repeat(20_000); // ~1 MB in all
  files["/home/user/ws/big.bin"] = "y".repeat(900_000); // too big for a batch
  await sb.writeFiles("vm-1", files);
  const runs = fs.calls.filter(([c]) => c === "run");
  const batches = runs.filter(([, , cmd]) => cmd.includes("node -e"));
  assert.ok(batches.length >= 2 && batches.length <= 3, `a handful of batches, not 41 commands (${batches.length})`);
  const written = {};
  for (const [, , , opts] of batches) {
    const stdin = Buffer.from(opts.stdin, "base64");
    assert.ok(stdin.length < 1024 * 1024, "each batch stays under Freestyle's 1 MiB stdin");
    for (const [p, b] of Object.entries(JSON.parse(stdin.toString()))) written[p] = Buffer.from(b, "base64").toString();
    assert.equal(opts.linuxUser, "user");
  }
  for (let i = 0; i < 40; i++) assert.equal(written[`/home/user/ws/f${i}.txt`], files[`/home/user/ws/f${i}.txt`]);
  assert.ok(!("/home/user/ws/big.bin" in written));
  assert.ok(runs.some(([, , cmd, opts]) => cmd.includes("cat >") && opts.env.MYNT_PATH === "/home/user/ws/big.bin"), "the big file goes on its own, in chunks");
});

test("the sandbox env file survives quotes and dollars when a shell sources it", () => {
  const env = { A: "it's \"quoted\" $HOME `x`", B: "plain", "BAD-NAME": "dropped" };
  const out = execFileSync("bash", ["-c", 'set -a; eval "$F"; set +a; printf "%s|%s|%s" "$A" "$B" "${BAD_NAME:-none}"'], { env: { F: envFile(env), PATH: process.env.PATH } }).toString();
  assert.equal(out, "it's \"quoted\" $HOME `x`|plain|none");
});

test("Freestyle sandboxes: set up as `user` with the env, run as it, detached commands tracked, previews and downloads unguessable", async () => {
  const fs = fakeFreestyle();
  const sb = new FreestyleSandboxes(fs, { usdPerHour: 0.4 });
  const created = await sb.createSandbox({ name: "mynt-build-ABC_123--x", ttlSeconds: 600, labels: { mynt_build: "b1" }, env: { GITHUB_TOKEN: "ghs_secret" } });
  assert.deepEqual(created, { id: "vm-1", state: "ready" });
  const [, , , body] = fs.calls[0];
  assert.equal(body.slug, "mynt-build-abc-123-x");
  assert.equal(body.ttlSeconds, 600);
  assert.deepEqual(body.firewall.rules, [{ action: "allow", source: {}, destination: { public: true } }]);
  const setup = fs.calls[1];
  assert.match(setup[2], /useradd --create-home --home-dir \/home\/user/);
  assert.ok(!setup[2].includes("ghs_secret"), "the env goes in the command's environment, not its text");
  assert.equal(Buffer.from(setup[3].env.MYNT_ENV, "base64").toString(), "GITHUB_TOKEN='ghs_secret'\n");

  await sb.exec("vm-1", "npm test", { timeoutSeconds: 900 });
  const run = fs.calls.at(-1);
  assert.equal(run[3].linuxUser, "user");
  assert.match(run[2], /^set -a; \[ -f ~\/\.mynt-env \] && \. ~\/\.mynt-env; set \+a; cd ~; bash -c "\$MYNT_CMD"$/);
  assert.equal(run[3].env.MYNT_CMD, "npm test");
  assert.equal(run[3].timeoutMs, 300_000, "capped at Freestyle's limit");

  const d = await sb.exec("vm-1", "node runner.mjs", { detached: true });
  assert.ok(Number.isInteger(d.processId));
  assert.match(fs.calls.at(-1)[2], new RegExp(`echo \\$\\? > /home/user/\\.mynt-procs/${d.processId}\\.exit`));
  assert.deepEqual(await sb.commandStatus("vm-1", d.processId), { running: false, exitCode: 7 });

  await sb.writeFile("vm-1", "/home/user/a.txt", "héllo");
  assert.equal(Buffer.from(fs.calls.at(-1)[3].stdin, "base64").toString(), "héllo");
  assert.equal(await sb.readFile("vm-1", "/home/user/a.txt"), "hello");
  assert.equal(await sb.readFile("vm-1", "/home/user/nope"), null);

  const { url } = await sb.host("vm-1", 8080);
  assert.match(url, /^https:\/\/mynt-pv-[0-9a-f]{24}\.style\.dev$/);
  assert.deepEqual(fs.routes.at(-1).slice(0, 1).concat(fs.routes.at(-1)[2]), ["vm-1", 28080]);
  const dl = await sb.downloadUrl("vm-1", "/home/user/mynt-out/app.tgz", 3600);
  assert.match(dl, /^https:\/\/mynt-dl-[0-9a-f]{24}\.style\.dev\/[0-9a-f]{36}$/);
  await assert.rejects(sb.downloadUrl("vm-1", "/x", 7200), /between 1 and 3600/);

  assert.equal(await sb.costDollars("vm-1"), 0.2, "half an hour at 0.40/h");
  assert.deepEqual((await sb.getSandbox("vm-1")).state, "ready");
  await sb.stop("vm-1");
  assert.deepEqual(fs.calls.at(-1), ["delete", "vm-1"]);
});

test("Freestyle machines for app workspaces: no lifetime but the host's backstops, paused and resumed, metered by the time they ran", async () => {
  const { FreestyleProvider } = await import("../dist/freestyle.js");
  const { sandboxGone } = await import("../dist/sandbox-host.js");
  const asked = [];
  const created = Date.now() - 10 * 3600_000; // made ten hours ago, ran one
  const fetch = async (url, init) => {
    const path = url.replace("https://api.freestyle.test/v5", "");
    asked.push([init.method, path, init.body ? JSON.parse(init.body) : null]);
    if (init.method === "GET" && path === "/vms/vm-gone") return new Response(JSON.stringify({ code: "NOT_FOUND", message: "not found: vm vm-gone" }), { status: 404 });
    if (init.method === "GET") return new Response(JSON.stringify({ id: "vm-1", state: "paused", totalRunSeconds: 3600, createdAt: new Date(created).toISOString() }));
    if (init.method === "POST" && path === "/vms") return new Response(JSON.stringify({ id: "vm-1" }));
    if (path.endsWith("/exec-await")) return new Response(JSON.stringify({ statusCode: 0, stdout: "v22.11.0\n", stderr: "" }));
    return new Response("{}");
  };
  const fs = new FreestyleProvider("fs-key", { fetch, base: "https://api.freestyle.test/v5" });
  const sb = new FreestyleSandboxes(fs, { usdPerHour: 0.3 });
  await sb.createSandbox({ name: "mynt-ws-app", labels: { mynt_role: "workspace" }, env: {}, maxRunSeconds: 43200, idleDeleteSeconds: 90000 });
  const body = asked.find(([m, p]) => m === "POST" && p === "/vms")[2];
  assert.equal(body.ttlSeconds, undefined, "no fixed lifetime: Freestyle's ttl counts paused time too");
  assert.equal(body.maxRunSeconds, 43200);
  assert.equal(body.autoDeleteSeconds, 90000);
  await sb.pause("vm-1");
  await sb.resume("vm-1");
  assert.deepEqual(asked.filter(([m, p]) => m === "POST" && /\/(pause|start)$/.test(p)).map(([, p]) => p), ["/vms/vm-1/pause", "/vms/vm-1/start"]);
  assert.equal((await sb.getSandbox("vm-1")).state, "archived", "paused reads as archived");
  // A workspace pays for the hour it ran; everything else is never under-counted (ten hours since it was made).
  assert.equal(Math.round((await sb.costDollars("vm-1", { runningOnly: true })) * 100) / 100, 0.3);
  assert.equal(Math.round(await sb.costDollars("vm-1")), 3);
  // A machine Freestyle no longer has is told apart from a passing error.
  const gone = await sb.getSandbox("vm-gone").catch((e) => e);
  assert.equal(sandboxGone(gone), true);
  assert.equal(sandboxGone(Object.assign(new Error("Freestyle POST /vms/x/exec-await: 503"), { status: 503 })), false);
  assert.equal(sandboxGone(new Error("something not found in the log")), false);
});
