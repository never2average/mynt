import { createHash, randomBytes, randomUUID } from "node:crypto";
import { operationalSetting } from "./platform-settings.js";
import { inTransaction, type Db } from "./db.js";
import { defaultGraceMs, failureMessage, GraceTracker } from "./transient.js";
import { seal, open } from "./vault.js";
import { boxOutput, type HostingCommandKind } from "./boxes.js";
import { UsageMeter, usageSampleMs } from "./usage-meter.js";
import { serialLoop } from "./worker.js";
import { EDGE_KEY_HEADER, edgePlaceholder, FreestyleProvider, isDirect, type DirectHostingProvider } from "./freestyle.js";
import { CA_BUNDLE, checkCompose, composeOverride, COMPOSE_FILES, releaseCompose, type ComposeCheck } from "./compose.js";
import { getRelease, shortDigest, verifyRelease, type BuildRelease } from "./build-releases.js";
import { imageStoreFromEnv, type ImageStore } from "./image-store.js";
import { releaseKey, type ReleaseKey } from "./release.js";
import type { ConfidentialHost } from "./confidential/host.js";

// Hosted runtime: developers' apps (their financial part: the server that holds the app key, calls
// contract actions and handles webhooks) run on an isolated VM per developer, from a build Mynt verified.
//
// Build once, deploy by digest. On a Mynt that keeps images (an image store is set up), a machine never builds: it
// is handed the release manifest Mynt signed, Mynt's public key, and one short-lived link per image archive. It
// checks the signature, fetches each archive, checks its sha256 against the signed manifest, and only then loads and
// starts it; anything that doesn't match stops the deploy before a container is touched, and what was running keeps
// running. The machine holds no credential for the store, and reaches it only while a deploy runs. On a Mynt with no
// image store the machine fetches the verified commit and builds it, as before (the legacy path below), and the
// record of what is online says which of the two it was.
//
// A VM is never reachable from the internet and never on the platform's network:
//
// - It boots, installs Docker, gVisor and WireGuard, generates its own WireGuard key (the private key never
//   leaves it), and registers with a one-time bootstrap token. Mynt gives it a tunnel address and an agent
//   token, and locks its cloud firewall down to WireGuard to the gateway, nothing else, in or out.
// - All its traffic goes through the tunnel. The gateway (on the platform host) only routes it to Mynt's
//   runtime API and the hosts the app's products declare (their hand-off URLs): the egress allowlist.
// - Its agent polls its policy over the tunnel: which apps to run, at which verified commit, with a
//   short-lived read-only token to fetch that commit and the app's dedicated key. Apps run under gVisor,
//   read-only, without capabilities, on 127.0.0.1; customers reach them through Mynt's edge and the tunnel.
// - The kill switch (an admin suspends a tenant, or a developer undeploys) drops the tenant from the
//   gateway's peers, routes and allowlist at once and powers its VM off.

export const TENANT_STATUSES = ["provisioning", "running", "suspended", "failed"] as const;
export type TenantStatus = (typeof TENANT_STATUSES)[number];
const TUNNEL_PREFIX = "10.88"; // tenants get 10.88.x.y/32; the gateway is 10.88.0.1
const GATEWAY_TUNNEL_IP = `${TUNNEL_PREFIX}.0.1`;
const PROXY_PORT = 8888; // the gateway's egress proxy (CONNECT to allowlisted hosts only)

export interface VmSpec {
  name: string;
  region: string;
  size: string;
  userData: string;
  tags: string[];
}
export interface HostingProvider {
  readonly name: string;
  createVm(spec: VmSpec): Promise<{ id: string }>;
  // Inbound: nothing. Outbound: WireGuard (UDP) to the gateway only.
  lockDown(vmId: string, gatewayIp: string, wireguardPort: number): Promise<void>;
  powerOff(vmId: string): Promise<void>;
  powerOn(vmId: string): Promise<void>;
  deleteVm(vmId: string): Promise<void>;
}

// DigitalOcean: one droplet per tenant, tagged, with its own cloud firewall once it has registered.
export class DigitalOceanProvider implements HostingProvider {
  readonly name = "digitalocean";
  constructor(
    private readonly token: string,
    private readonly opts: { image?: string; fetch?: typeof fetch } = {},
  ) {}

  private async call(method: string, path: string, body?: unknown) {
    const res = await (this.opts.fetch ?? fetch)(`https://api.digitalocean.com/v2${path}`, {
      method,
      headers: { Authorization: `Bearer ${this.token}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`DigitalOcean ${method} ${path}: ${res.status} ${text.slice(0, 200)}`);
    return text ? JSON.parse(text) : null;
  }

  async createVm(spec: VmSpec) {
    const r = await this.call("POST", "/droplets", {
      name: spec.name,
      region: spec.region,
      size: spec.size,
      image: this.opts.image ?? "ubuntu-24-04-x64",
      user_data: spec.userData,
      tags: spec.tags,
      ipv6: false,
      monitoring: true,
    });
    return { id: String(r.droplet.id) };
  }

  async lockDown(vmId: string, gatewayIp: string, wireguardPort: number) {
    await this.call("POST", "/firewalls", {
      name: `mynt-tenant-${vmId}`,
      inbound_rules: [],
      outbound_rules: [{ protocol: "udp", ports: String(wireguardPort), destinations: { addresses: [`${gatewayIp}/32`] } }],
      droplet_ids: [Number(vmId)],
    });
  }

  async powerOff(vmId: string) {
    await this.call("POST", `/droplets/${vmId}/actions`, { type: "power_off" });
  }

  async powerOn(vmId: string) {
    await this.call("POST", `/droplets/${vmId}/actions`, { type: "power_on" });
  }

  async deleteVm(vmId: string) {
    await this.call("DELETE", `/droplets/${vmId}`);
  }
}

export interface HostingConfig {
  publicUrl: string; // where VMs reach Mynt (bootstrap, policy) through the tunnel
  gatewayEndpoint: string; // host:port of the gateway's WireGuard
  gatewayPublicKey: string;
  gatewayIp: string; // the gateway's public IP, the only address tenants may send to
  region: string;
  size: string;
  appsDomain: string | null; // apps are served at <app>.<appsDomain>
}

export function hostingConfigFromEnv(env = process.env): HostingConfig | null {
  if (env.FREESTYLE_API_KEY && env.PUBLIC_URL)
    return {
      publicUrl: env.PUBLIC_URL.replace(/\/+$/, ""),
      gatewayEndpoint: "",
      gatewayPublicKey: "",
      gatewayIp: "",
      region: env.HOSTING_REGION ?? "",
      size: env.HOSTING_SIZE ?? "",
      appsDomain: env.HOSTING_APPS_DOMAIN ?? null,
    };
  const need = ["HOSTING_GATEWAY_ENDPOINT", "HOSTING_GATEWAY_PUBLIC_KEY", "PUBLIC_URL"];
  if (need.some((k) => !env[k])) return null;
  const endpoint = env.HOSTING_GATEWAY_ENDPOINT!;
  return {
    publicUrl: env.PUBLIC_URL!.replace(/\/+$/, ""),
    gatewayEndpoint: endpoint,
    gatewayPublicKey: env.HOSTING_GATEWAY_PUBLIC_KEY!,
    gatewayIp: env.HOSTING_GATEWAY_IP ?? endpoint.split(":")[0],
    region: env.HOSTING_REGION ?? "blr1",
    size: env.HOSTING_SIZE ?? "s-1vcpu-2gb",
    appsDomain: env.HOSTING_APPS_DOMAIN ?? null,
  };
}

export function hostingProviderFromEnv(env = process.env): HostingProvider | DirectHostingProvider | null {
  if (env.FREESTYLE_API_KEY) return new FreestyleProvider(env.FREESTYLE_API_KEY);
  return env.HOSTING_DO_TOKEN ? new DigitalOceanProvider(env.HOSTING_DO_TOKEN, { image: env.HOSTING_DO_IMAGE }) : null;
}

export interface Tenant {
  id: string;
  developer_id: string | null; // a developer's own hosting, from before workspaces
  workspace_id: string | null; // a workspace's hosting
  provider: string;
  vm_id: string | null;
  status: TenantStatus;
  tunnel_ip: string | null;
  wg_public_key: string | null;
  error: string | null;
  created_at: string;
  updated_at: string;
}
export interface HostedApp {
  deployed_by?: string; // whose approved connection fetches its source
  app_id: string;
  tenant_id: string;
  build_id: string;
  repository: string;
  commit_sha: string;
  port: number;
  status: "deploying" | "running" | "stopped";
  error?: string | null;
  // A compose app: the services Mynt serves, each on its own VM port and address.
  services?: HostedService[];
  // Set on a copy that went online beside another (deployCandidate): it is served at an address of its own.
  address_tag?: string;
  // What runs, when it came from Mynt's image store: the release and each image's digests. Absent when the machine
  // built the images itself from the verified commit.
  release?: OnlineRelease;
  updated_at: string;
}
// The release a hosted copy runs, as Mynt recorded it when it handed the machine the signed manifest. `loaded` is
// what the machine reported after it verified and loaded each archive (null until it has).
export interface OnlineRelease {
  build_id: string;
  key_id: string;
  manifest_sha256: string;
  images: { service: string; image_digest: string; archive_sha256: string; archive_bytes: number; tag: string }[];
  verified_on_machine_at: string | null;
  loaded: { tag: string; archive_sha256: string; image_id: string }[] | null;
}
// A build's release, checked against Mynt's release key, ready to hand to a machine.
export interface DeployRelease {
  release: BuildRelease;
  key: ReleaseKey;
}
// A second copy of an app, put online beside the one serving so it can be tested before anything is switched to it
// (deployCandidate). It has a VM and an address of its own; promoteCandidate makes it the copy the app is served from,
// dropCandidate removes it. One at a time per app.
export interface HostedCandidate {
  id: string;
  app_id: string;
  tenant_id: string;
  build_id: string;
  repository: string;
  commit_sha: string;
  port: number;
  status: "deploying" | "running" | "failed" | "promoted" | "removed";
  error: string | null;
  services?: HostedService[];
  address_tag: string;
  created_at: string;
  updated_at: string;
}
export interface HostedService {
  service: string;
  expose: string;
  port: number; // on the VM
  domain: string | null;
}

const TABLES = `
  CREATE TABLE IF NOT EXISTS financial_products.hosting_tenants (
    id uuid PRIMARY KEY,
    developer_id uuid NOT NULL UNIQUE REFERENCES financial_products.users(id),
    provider text NOT NULL,
    vm_id text,
    status text NOT NULL CHECK (status IN ('provisioning', 'running', 'suspended', 'failed')),
    tunnel_index integer UNIQUE,
    wg_public_key text UNIQUE,
    bootstrap_hash text,
    bootstrap_expires_at timestamptz,
    agent_hash text UNIQUE,
    error text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE TABLE IF NOT EXISTS financial_products.hosted_apps (
    app_id uuid PRIMARY KEY REFERENCES financial_products.apps(id),
    tenant_id uuid NOT NULL REFERENCES financial_products.hosting_tenants(id),
    build_id uuid NOT NULL,
    repository text NOT NULL,
    commit_sha text NOT NULL,
    port integer NOT NULL,
    app_key_sealed text NOT NULL,
    status text NOT NULL CHECK (status IN ('deploying', 'running', 'stopped')),
    updated_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (tenant_id, port)
  );
  -- What the developer asked their VM to do (status, logs, restart, exec in one of their app containers); the
  -- VM's agent claims them over the tunnel and reports back.
  CREATE TABLE IF NOT EXISTS financial_products.hosting_commands (
    id uuid PRIMARY KEY,
    tenant_id uuid NOT NULL REFERENCES financial_products.hosting_tenants(id),
    app_id uuid NOT NULL,
    kind text NOT NULL CHECK (kind IN ('status', 'logs', 'restart', 'exec')),
    args jsonb NOT NULL DEFAULT '{}',
    status text NOT NULL CHECK (status IN ('queued', 'running', 'done', 'expired')),
    exit_code integer,
    output text,
    requested_by uuid,
    created_at timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz
  );
  ALTER TABLE financial_products.hosting_tenants ADD COLUMN IF NOT EXISTS access_identity text;
  ALTER TABLE financial_products.hosting_tenants ADD COLUMN IF NOT EXISTS runtime text;
  ALTER TABLE financial_products.hosted_apps ADD COLUMN IF NOT EXISTS egress jsonb;
  ALTER TABLE financial_products.hosted_apps ADD COLUMN IF NOT EXISTS error text;
  ALTER TABLE financial_products.hosted_apps ADD COLUMN IF NOT EXISTS compose_file text;
  ALTER TABLE financial_products.hosted_apps ADD COLUMN IF NOT EXISTS services jsonb;
  ALTER TABLE financial_products.hosted_apps ADD COLUMN IF NOT EXISTS vm_id text;
  ALTER TABLE financial_products.hosted_apps ADD COLUMN IF NOT EXISTS runtime text;
  CREATE INDEX IF NOT EXISTS hosting_commands_tenant_idx ON financial_products.hosting_commands (tenant_id, status, created_at);
  -- A workspace's hosting: its apps run there, whoever deploys them, and only its owners and admins log in to it. The
  -- developer tenants from before workspaces keep the apps they host until those are deployed again.
  ALTER TABLE financial_products.hosting_tenants ALTER COLUMN developer_id DROP NOT NULL;
  ALTER TABLE financial_products.hosting_tenants ADD COLUMN IF NOT EXISTS workspace_id uuid UNIQUE;
  -- Who deployed the running commit: the source is fetched through their own approved connection.
  ALTER TABLE financial_products.hosted_apps ADD COLUMN IF NOT EXISTS deployed_by uuid;
  -- Whose the tenant's current VM login is.
  ALTER TABLE financial_products.hosting_tenants ADD COLUMN IF NOT EXISTS access_granted_to uuid;
  -- A copy that went online beside another keeps the address it was tested at (see hosted_candidates).
  ALTER TABLE financial_products.hosted_apps ADD COLUMN IF NOT EXISTS address_tag text;
  -- A second copy of an app, online beside the one serving while it is tested (direct hosting only): its own VM and
  -- its own address. 'running' means it answers; 'promoted' that it became the serving copy (its VM is then the
  -- app's); 'failed' and 'removed' that it is gone. replaced_vm_id and replaced_routes are what the switch left
  -- behind (the copy that served until then), removed once calls in flight to it have had time to finish.
  CREATE TABLE IF NOT EXISTS financial_products.hosted_candidates (
    id uuid PRIMARY KEY,
    app_id uuid NOT NULL REFERENCES financial_products.apps(id),
    tenant_id uuid NOT NULL REFERENCES financial_products.hosting_tenants(id),
    build_id uuid NOT NULL,
    repository text NOT NULL,
    commit_sha text NOT NULL,
    port integer NOT NULL,
    app_key_sealed text NOT NULL,
    status text NOT NULL CHECK (status IN ('deploying', 'running', 'failed', 'promoted', 'removed')),
    error text,
    egress jsonb,
    compose_file text,
    services jsonb,
    vm_id text,
    runtime text,
    address_tag text NOT NULL,
    deployed_by uuid,
    replaced_vm_id text,
    replaced_routes jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE UNIQUE INDEX IF NOT EXISTS hosted_candidates_active_idx ON financial_products.hosted_candidates (app_id) WHERE status IN ('deploying', 'running');
  -- The release a copy runs (OnlineRelease), when it came from Mynt's image store.
  ALTER TABLE financial_products.hosted_apps ADD COLUMN IF NOT EXISTS release jsonb;
  ALTER TABLE financial_products.hosted_candidates ADD COLUMN IF NOT EXISTS release jsonb;
  -- Every build that went online for an app, in order: what rollback_deploy goes back to, and what retention keeps.
  CREATE TABLE IF NOT EXISTS financial_products.hosted_releases (
    id uuid PRIMARY KEY,
    app_id uuid NOT NULL,
    build_id uuid NOT NULL,
    commit_sha text NOT NULL,
    release jsonb,
    how text NOT NULL,
    went_online_at timestamptz NOT NULL DEFAULT now()
  );
  CREATE INDEX IF NOT EXISTS hosted_releases_app_idx ON financial_products.hosted_releases (app_id, went_online_at DESC);
`;

// gVisor's release, pinned and checked against its published SHA-512.
export const GVISOR_HOST = "storage.googleapis.com";
export const GVISOR_RELEASE = "20261019";

// First boot of a direct VM: the developer's own Linux user (docker, no sudo), and gVisor for the apps'
// containers when it installs (otherwise they run on Docker's default runtime, still in the developer's own VM).
const DIRECT_SETUP = `set -e
id developer >/dev/null 2>&1 || sudo -n useradd --create-home --shell /bin/bash developer
sudo -n usermod -aG docker developer
docker version --format '{{.Server.Version}}'
if ! docker info --format '{{json .Runtimes}}' | grep -q runsc; then
  ( set -e; T=$(mktemp -d); cd "$T"; U=https://${GVISOR_HOST}/gvisor/releases/release/${GVISOR_RELEASE}/x86_64
    curl -fsSLO "$U/gvisor.tar.bz2"; curl -fsSLO "$U/gvisor.tar.bz2.sha512"; sha512sum -c gvisor.tar.bz2.sha512 >/dev/null
    mkdir g && tar -xjf gvisor.tar.bz2 -C g && sudo -n install -m 755 "$(find g -name runsc -type f | head -1)" /usr/local/bin/runsc
    sudo -n /usr/local/bin/runsc install >/dev/null 2>&1 && sudo -n systemctl restart docker; cd /; rm -rf "$T" ) || echo "gVisor didn't install"
fi
docker info --format '{{json .Runtimes}}' | grep -q runsc && echo "runtime: runsc" || echo "runtime: runc"`;

// Builds the verified commit and runs it: a compose app as a project with Mynt's override on top, otherwise its
// Dockerfile, hardened. NAME, SHA, PORT, SOURCE_URL, SOURCE_TOKEN, COMPOSE_FILE_NAME, COMPOSE_OVERRIDE and the
// MYNT_* settings come from the environment. MYNT_VENDOR_SIGNING_SECRET is set only for an app that serves a vendor
// service (app-services.ts): a compose app passes it to the service that needs it (\${MYNT_VENDOR_SIGNING_SECRET:-}).
const DIRECT_DEPLOY = `set -euo pipefail
DIR="$HOME/apps/$NAME/$SHA"
if [ ! -d "$DIR" ]; then
  mkdir -p "$DIR.tmp"
  curl -fsSL -H "Authorization: Bearer $SOURCE_TOKEN" "$SOURCE_URL" | tar -xz -C "$DIR.tmp" --strip-components=1
  mv "$DIR.tmp" "$DIR"
fi
cd "$DIR"
if [ -n "$COMPOSE_FILE_NAME" ]; then
  printf '%s' "$COMPOSE_OVERRIDE" > .mynt-override.json
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  docker compose -p "$NAME" -f "$COMPOSE_FILE_NAME" -f .mynt-override.json up -d --build --remove-orphans --wait --wait-timeout 300
else
  IMG="mynt/$NAME:$SHA"
  docker image inspect "$IMG" >/dev/null 2>&1 || docker build -q -t "$IMG" . >/dev/null
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  docker run -d --name "$NAME" --runtime "$RUNTIME" --restart unless-stopped --read-only --tmpfs /tmp --cap-drop ALL \\
    --security-opt no-new-privileges --memory 1g --cpus 1 -p "$PORT:8080" -e MYNT_API_KEY -e MYNT_BASE_URL -e MYNT_VENDOR_SIGNING_SECRET \\
    -v /etc/ssl/certs/ca-certificates.crt:${CA_BUNDLE}:ro -e SSL_CERT_FILE=${CA_BUNDLE} -e NODE_EXTRA_CA_CERTS=${CA_BUNDLE} \\
    -e REQUESTS_CA_BUNDLE=${CA_BUNDLE} -e CURL_CA_BUNDLE=${CA_BUNDLE} "$IMG" >/dev/null
fi
ls -1dt "$HOME/apps/$NAME"/*/ 2>/dev/null | tail -n +3 | xargs -r rm -rf
echo "running $NAME at $SHA"`;

// Runs a release: nothing is built here. RELEASE_MANIFEST is the manifest Mynt signed (sha256sum format),
// RELEASE_SIGNATURE its Ed25519 signature (base64), RELEASE_PUBLIC_KEY Mynt's public release key (PEM), and
// RELEASE_IMAGES one line per image: "<sha256> <file> <tag> <link>", the link reading that one archive from Mynt's
// image store for a few minutes. Order matters and is the point:
//   1. the signature on the manifest is checked with openssl, before anything is fetched;
//   2. each archive must be named in the signed manifest with exactly that sha256;
//   3. each archive is fetched and hashed, and loaded only if the hash is the manifest's;
//   4. only then is anything stopped or started, from the loaded images by their tags, never pulled, never built.
// A refusal (exit 41 to 45, with a line saying which) leaves whatever was running as it was. A tag is
// mynt-release/<name>:<first 16 of the archive's sha256>, made here only after that archive passed, so an image
// already on the machine under that tag is one that passed before.
export const DIRECT_DEPLOY_RELEASE = `set -euo pipefail
umask 077
DIR="$HOME/releases/$NAME"
mkdir -p "$DIR" && cd "$DIR"
printf '%s' "$RELEASE_MANIFEST" > SHA256SUMS
printf '%s' "$RELEASE_SIGNATURE" | base64 -d > SHA256SUMS.sig
printf '%s' "$RELEASE_PUBLIC_KEY" > mynt-release-key.pem
openssl pkeyutl -verify -pubin -inkey mynt-release-key.pem -rawin -in SHA256SUMS -sigfile SHA256SUMS.sig >/dev/null 2>&1 \\
  || { echo "refused: Mynt's signature on the release manifest doesn't verify on this machine ($(openssl version 2>&1 | cut -c1-40))"; exit 41; }
echo "verified Mynt's signature on the release manifest"
printf '%s\\n' "$RELEASE_IMAGES" | while read -r SUM FILE TAG URL; do
  [ -n "$SUM" ] || continue
  grep -qxF "$SUM  $FILE" SHA256SUMS || { echo "refused: $FILE isn't in the signed manifest with that sha256"; exit 42; }
  if ! docker image inspect "$TAG" >/dev/null 2>&1; then
    curl -fsSL "$URL" -o "$FILE.part" 2>/dev/null || { rm -f "$FILE.part"; echo "refused: $FILE couldn't be fetched from Mynt's image store"; exit 45; }
    GOT=$(sha256sum "$FILE.part" | cut -d' ' -f1)
    [ "$GOT" = "$SUM" ] || { rm -f "$FILE.part"; echo "refused: $FILE hashes to $GOT, not the $SUM the signed manifest lists"; exit 43; }
    LOADED=$(docker load -i "$FILE.part" | sed -n 's/^Loaded image\\( ID\\)\\{0,1\\}: //p' | head -1)
    rm -f "$FILE.part"
    [ -n "$LOADED" ] || { echo "refused: $FILE didn't load as an image"; exit 44; }
    docker tag "$LOADED" "$TAG"
  fi
  echo "image $TAG $SUM $(docker image inspect -f '{{.Id}}' "$TAG")"
done
if [ -n "$COMPOSE_TEXT" ]; then
  printf '%s' "$COMPOSE_TEXT" > compose.mynt.json
  printf '%s' "$COMPOSE_OVERRIDE" > .mynt-override.json
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  docker compose -p "$NAME" --project-directory "$DIR" -f compose.mynt.json -f .mynt-override.json up -d --no-build --pull never --remove-orphans --wait --wait-timeout 300
else
  TAG=$(printf '%s\\n' "$RELEASE_IMAGES" | head -1 | cut -d' ' -f3)
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  docker run -d --name "$NAME" --pull never --runtime "$RUNTIME" --restart unless-stopped --read-only --tmpfs /tmp --cap-drop ALL \\
    --security-opt no-new-privileges --memory 1g --cpus 1 -p "$PORT:8080" -e MYNT_API_KEY -e MYNT_BASE_URL -e MYNT_VENDOR_SIGNING_SECRET \\
    -v /etc/ssl/certs/ca-certificates.crt:${CA_BUNDLE}:ro -e SSL_CERT_FILE=${CA_BUNDLE} -e NODE_EXTRA_CA_CERTS=${CA_BUNDLE} \\
    -e REQUESTS_CA_BUNDLE=${CA_BUNDLE} -e CURL_CA_BUNDLE=${CA_BUNDLE} "$TAG" >/dev/null
fi
# Images nothing runs any more (an earlier release's) go; a rollback fetches and checks its archives again.
docker image prune -af >/dev/null 2>&1 || true
rm -rf "$HOME/apps/$NAME" 2>/dev/null || true
echo "running $NAME from release $RELEASE_ID"`;

// The tag a release's image gets on a machine once its archive passed.
export const releaseTag = (name: string, archiveSha256: string) => `mynt-release/${name}:${archiveSha256.slice(0, 16)}`;

// One line per compose service: its state and since when, health, how often Docker restarted it, its image.
const SERVICE_STATUS =
  '{{index .Config.Labels "com.docker.compose.service"}}: {{.State.Status}} since {{.State.StartedAt}}, health {{if .State.Health}}{{.State.Health.Status}}{{else}}n/a{{end}}, restarts {{.RestartCount}}, image {{.Config.Image}}';

// The same commands the tunnel agent runs, for a direct VM: against the compose project when the app is one
// (a service can be named in $SERVICE), otherwise its container. exec's command arrives as $CMD.
export function directCommand(kind: HostingCommandKind, name: string, args: Record<string, unknown>): string {
  if (!/^mynt-app-[0-9a-f]{8}$/.test(name)) throw new Error("Not an app container");
  const tail = Math.max(1, Math.min(2000, Number(args.tail ?? 200)));
  const timeout = Math.max(1, Math.min(120, Number(args.timeout_seconds ?? 60)));
  const project = `[ -n "$(docker compose -p ${name} ps -aq 2>/dev/null)" ]`;
  const cmd: Record<HostingCommandKind, [string, string]> = {
    status: [
      // Every service's container, stopped ones too (a crash loop shows in its restarts).
      `docker inspect -f '${SERVICE_STATUS}' $(docker compose -p ${name} ps -aq) && docker stats --no-stream --format '{{.Name}}: {{.CPUPerc}} CPU, {{.MemUsage}} memory' $(docker compose -p ${name} ps -q)`,
      `docker inspect -f '{{.State.Status}} since {{.State.StartedAt}}, health {{if .State.Health}}{{.State.Health.Status}}{{else}}n/a{{end}}, restarts {{.RestartCount}}, image {{.Config.Image}}' ${name} && docker stats --no-stream --format '{{.CPUPerc}} CPU, {{.MemUsage}} memory' ${name}`,
    ],
    logs: [`docker compose -p ${name} logs --timestamps --tail ${tail} $SERVICE`, `docker logs --timestamps --tail ${tail} ${name}`],
    restart: [`docker compose -p ${name} restart $SERVICE`, `docker restart ${name}`],
    exec: [
      `timeout ${timeout} docker compose -p ${name} exec -T "\${SERVICE:-$(docker compose -p ${name} ps --services | head -1)}" sh -c "$CMD"`,
      `timeout ${timeout} docker exec ${name} sh -c "$CMD"`,
    ],
  };
  const [compose, single] = cmd[kind];
  return `if ${project}; then ${compose}; else ${single}; fi 2>&1`;
}

// The settings a deploy may hand an app besides Mynt's own (the key placeholder and addresses), by name.
export const HOSTED_SETTINGS = ["MYNT_VENDOR_SIGNING_SECRET"];

// The container an app runs in on its VM.
export const containerName = (appId: string) => `mynt-app-${appId.slice(0, 8)}`;
export interface HostingCommand {
  id: string;
  app_id: string;
  kind: HostingCommandKind;
  args: Record<string, unknown>;
  status: "queued" | "running" | "done" | "expired";
  exit_code: number | null;
  output: string | null;
  created_at: string;
  finished_at: string | null;
}
const toCommand = (r: Record<string, unknown>): HostingCommand => ({
  id: r.id as string,
  app_id: r.app_id as string,
  kind: r.kind as HostingCommandKind,
  args: (typeof r.args === "string" ? JSON.parse(r.args) : r.args) as Record<string, unknown>,
  status: r.status as HostingCommand["status"],
  exit_code: (r.exit_code as number | null) ?? null,
  output: (r.output as string | null) ?? null,
  created_at: iso(r.created_at)!,
  finished_at: iso(r.finished_at),
});

const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const iso = (v: unknown) => (v == null ? null : new Date(v as string).toISOString());
const tunnelIp = (index: number | null) => (index == null ? null : `${TUNNEL_PREFIX}.${Math.floor(index / 250) + 1}.${(index % 250) + 2}`);
const toTenant = (r: Record<string, unknown>): Tenant => ({
  id: r.id as string,
  developer_id: (r.developer_id as string | null) ?? null,
  workspace_id: (r.workspace_id as string | null) ?? null,
  provider: r.provider as string,
  vm_id: (r.vm_id as string | null) ?? null,
  status: r.status as TenantStatus,
  tunnel_ip: tunnelIp((r.tunnel_index as number | null) ?? null),
  wg_public_key: (r.wg_public_key as string | null) ?? null,
  error: (r.error as string | null) ?? null,
  created_at: iso(r.created_at)!,
  updated_at: iso(r.updated_at)!,
});
const toHostedApp = (r: Record<string, unknown>): HostedApp => ({
  app_id: r.app_id as string,
  tenant_id: r.tenant_id as string,
  build_id: r.build_id as string,
  repository: r.repository as string,
  commit_sha: r.commit_sha as string,
  port: Number(r.port),
  status: r.status as HostedApp["status"],
  ...(r.error ? { error: r.error as string } : {}),
  ...(r.services ? { services: (typeof r.services === "string" ? JSON.parse(r.services) : r.services) as HostedService[] } : {}),
  ...(r.deployed_by ? { deployed_by: r.deployed_by as string } : {}),
  ...(r.address_tag ? { address_tag: r.address_tag as string } : {}),
  ...(r.release ? { release: (typeof r.release === "string" ? JSON.parse(r.release) : r.release) as OnlineRelease } : {}),
  updated_at: iso(r.updated_at)!,
});
const toCandidate = (r: Record<string, unknown>): HostedCandidate => ({
  id: r.id as string,
  app_id: r.app_id as string,
  tenant_id: r.tenant_id as string,
  build_id: r.build_id as string,
  repository: r.repository as string,
  commit_sha: r.commit_sha as string,
  port: Number(r.port),
  status: r.status as HostedCandidate["status"],
  error: (r.error as string | null) ?? null,
  ...(r.services ? { services: (typeof r.services === "string" ? JSON.parse(r.services) : r.services) as HostedService[] } : {}),
  address_tag: r.address_tag as string,
  created_at: iso(r.created_at)!,
  updated_at: iso(r.updated_at)!,
});
// Which record a deploy job works on: the copy an app is served from (hosted_apps, by app), or a second copy beside
// it (hosted_candidates, by its own id).
type CopyRef = { table: "hosted_apps"; key: "app_id"; id: string } | { table: "hosted_candidates"; key: "id"; id: string };
const servingRef = (appId: string): CopyRef => ({ table: "hosted_apps", key: "app_id", id: appId });
const candidateRef = (id: string): CopyRef => ({ table: "hosted_candidates", key: "id", id });
const parsed = <V>(v: unknown, otherwise: V): V => ((typeof v === "string" ? JSON.parse(v) : v) ?? otherwise) as V;

// What a VM runs at first boot: it installs its runtime, makes its own WireGuard key, registers, brings up
// the tunnel with all traffic through it, and starts the agent loop that reconciles apps from its policy.
export function tenantUserData(cfg: HostingConfig, bootstrapToken: string): string {
  return `#!/bin/bash
# Mynt tenant VM: no inbound access; everything goes through the WireGuard tunnel to the gateway.
set -euo pipefail
exec >>/var/log/mynt-tenant.log 2>&1
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get install -yq docker.io wireguard-tools jq curl openssl
curl -fsSL https://gvisor.dev/archive.key | gpg --dearmor -o /usr/share/keyrings/gvisor-archive-keyring.gpg
echo "deb [signed-by=/usr/share/keyrings/gvisor-archive-keyring.gpg] https://storage.googleapis.com/gvisor/releases release main" >/etc/apt/sources.list.d/gvisor.list
apt-get update -q && apt-get install -yq runsc
runsc install && systemctl restart docker
umask 077
mkdir -p /etc/mynt
wg genkey | tee /etc/mynt/wg.key | wg pubkey >/etc/mynt/wg.pub
REG=$(curl -fsS -X POST ${cfg.publicUrl}/v1/hosting/bootstrap -H 'Content-Type: application/json' \\
  -d "{\\"token\\":\\"${bootstrapToken}\\",\\"wg_public_key\\":\\"$(cat /etc/mynt/wg.pub)\\"}")
echo "$REG" | jq -r .agent_token >/etc/mynt/agent.token
cat >/etc/wireguard/wg0.conf <<WG
[Interface]
Address = $(echo "$REG" | jq -r .tunnel_ip)/32
PrivateKey = $(cat /etc/mynt/wg.key)
[Peer]
PublicKey = ${cfg.gatewayPublicKey}
Endpoint = ${cfg.gatewayEndpoint}
AllowedIPs = 0.0.0.0/0
PersistentKeepalive = 25
WG
systemctl enable --now wg-quick@wg0
# Image builds pull through the gateway's proxy too.
mkdir -p /etc/systemd/system/docker.service.d
printf '[Service]\nEnvironment=HTTPS_PROXY=http://${GATEWAY_TUNNEL_IP}:${PROXY_PORT} HTTP_PROXY=http://${GATEWAY_TUNNEL_IP}:${PROXY_PORT}\n' >/etc/systemd/system/docker.service.d/proxy.conf
systemctl daemon-reload && systemctl restart docker
cat >/usr/local/bin/mynt-agent <<'AGENT'
#!/bin/bash
# Reconciles the apps this VM runs with its policy from Mynt, every 30 seconds.
set -uo pipefail
PROXY=http://${GATEWAY_TUNNEL_IP}:${PROXY_PORT}
while true; do
  POLICY=$(curl -fsS -x "$PROXY" ${cfg.publicUrl}/v1/hosting/policy -H "Authorization: Bearer $(cat /etc/mynt/agent.token)") || { sleep 30; continue; }
  WANT=$(echo "$POLICY" | jq -r '.apps[].name')
  for c in $(docker ps -a --format '{{.Names}}' | grep '^mynt-app-' || true); do
    echo "$WANT" | grep -qx "$c" || docker rm -f "$c"
  done
  echo "$POLICY" | jq -c '.apps[]' | while read -r app; do
    NAME=$(echo "$app" | jq -r .name); SHA=$(echo "$app" | jq -r .commit_sha); IMG="mynt/$NAME:$SHA"
    REL=$(echo "$app" | jq -r '.release.id // empty')
    if [ -n "$REL" ]; then
      # A release from Mynt's image store: nothing is built here. Mynt's signature on the manifest is checked first,
      # then the archive's sha256 against the signed manifest; only an archive that passes both is loaded and run.
      IMG="mynt-release/$NAME:$REL"
      if ! docker image inspect "$IMG" >/dev/null 2>&1; then
        D=$(mktemp -d)
        echo "$app" | jq -j .release.manifest >"$D/SHA256SUMS"
        echo "$app" | jq -r .release.signature | base64 -d >"$D/SHA256SUMS.sig"
        echo "$app" | jq -j .release.public_key >"$D/key.pem"
        SUM=$(echo "$app" | jq -r .release.image.sha256); FILE=$(echo "$app" | jq -r .release.image.file)
        if openssl pkeyutl -verify -pubin -inkey "$D/key.pem" -rawin -in "$D/SHA256SUMS" -sigfile "$D/SHA256SUMS.sig" >/dev/null 2>&1 \\
          && grep -qxF "$SUM  $FILE" "$D/SHA256SUMS" \\
          && curl -fsSL -x "$PROXY" "$(echo "$app" | jq -r .release.image.url)" -o "$D/image" 2>/dev/null \\
          && [ "$(sha256sum "$D/image" | cut -d' ' -f1)" = "$SUM" ]; then
          LOADED=$(docker load -i "$D/image" | sed -n 's/^Loaded image\\( ID\\)\\{0,1\\}: //p' | head -1)
          [ -n "$LOADED" ] && docker tag "$LOADED" "$IMG"
        else
          echo "refused the release of $NAME: its signature or its archive's sha256 didn't verify"
        fi
        rm -rf "$D"
      fi
      docker image inspect "$IMG" >/dev/null 2>&1 || continue
    elif ! docker image inspect "$IMG" >/dev/null 2>&1; then
      DIR=$(mktemp -d)
      curl -fsSL -x "$PROXY" -H "Authorization: Bearer $(echo "$app" | jq -r .source_token)" "$(echo "$app" | jq -r .source_url)" | tar -xz -C "$DIR" --strip-components=1
      docker build -q -t "$IMG" "$DIR" && rm -rf "$DIR"
    fi
    if [ "$(docker inspect -f '{{.Config.Image}}' "$NAME" 2>/dev/null)" != "$IMG" ]; then
      docker rm -f "$NAME" >/dev/null 2>&1 || true
      docker run -d --name "$NAME" --restart unless-stopped --runtime runsc --read-only --tmpfs /tmp \\
        --cap-drop ALL --security-opt no-new-privileges --memory 512m --cpus 0.5 \\
        -p "$(echo "$app" | jq -r .tunnel_ip):$(echo "$app" | jq -r .port):8080" \\
        -e HTTPS_PROXY="$PROXY" -e HTTP_PROXY="$PROXY" \\
        -e MYNT_API_KEY="$(echo "$app" | jq -r .app_key)" -e MYNT_BASE_URL="$(echo "$app" | jq -r .mynt_base_url)" "$IMG"
    fi
  done
  sleep 30
done
AGENT
chmod 700 /usr/local/bin/mynt-agent
cat >/usr/local/bin/mynt-agent-commands <<'AGENT'
#!/bin/bash
# Runs what the developer asked for (status, logs, restart, exec) against their own app containers only, every
# few seconds. exec runs inside the app's container, under gVisor, never on this VM.
set -uo pipefail
PROXY=http://${GATEWAY_TUNNEL_IP}:${PROXY_PORT}
AUTH="Authorization: Bearer $(cat /etc/mynt/agent.token)"
while true; do
  CMDS=$(curl -fsS -x "$PROXY" ${cfg.publicUrl}/v1/hosting/commands -H "$AUTH") || { sleep 5; continue; }
  echo "$CMDS" | jq -c '.commands[]' | while read -r c; do
    ID=$(echo "$c" | jq -r .id); NAME=$(echo "$c" | jq -r .container); KIND=$(echo "$c" | jq -r .kind)
    echo "$NAME" | grep -Eqx 'mynt-app-[0-9a-f]{8}' || continue
    case "$KIND" in
      status) OUT=$(docker inspect -f '{{.State.Status}} since {{.State.StartedAt}}, health {{if .State.Health}}{{.State.Health.Status}}{{else}}n/a{{end}}, restarts {{.RestartCount}}, image {{.Config.Image}}' "$NAME" 2>&1 && docker stats --no-stream --format '{{.CPUPerc}} CPU, {{.MemUsage}} memory' "$NAME" 2>&1); RC=$? ;;
      logs) OUT=$(docker logs --timestamps --tail "$(echo "$c" | jq -r '.args.tail // 200')" "$NAME" 2>&1); RC=$? ;;
      restart) OUT=$(docker restart "$NAME" 2>&1); RC=$? ;;
      exec) OUT=$(timeout "$(echo "$c" | jq -r '.args.timeout_seconds // 60')" docker exec "$NAME" sh -c "$(echo "$c" | jq -r .args.command)" 2>&1); RC=$? ;;
      *) continue ;;
    esac
    printf '%s' "$OUT" | tail -c 64000 | jq -Rs --argjson rc "$RC" '{exit_code: $rc, output: .}' |
      curl -fsS -x "$PROXY" -X POST ${cfg.publicUrl}/v1/hosting/commands/$ID/result -H "$AUTH" -H 'Content-Type: application/json' --data-binary @- >/dev/null || true
  done
  sleep 3
done
AGENT
chmod 700 /usr/local/bin/mynt-agent-commands
cat >/etc/systemd/system/mynt-agent.service <<UNIT
[Unit]
After=wg-quick@wg0.service docker.service
[Service]
ExecStart=/usr/local/bin/mynt-agent
Restart=always
[Install]
WantedBy=multi-user.target
UNIT
cat >/etc/systemd/system/mynt-agent-commands.service <<UNIT
[Unit]
After=wg-quick@wg0.service docker.service
[Service]
ExecStart=/usr/local/bin/mynt-agent-commands
Restart=always
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload && systemctl enable --now mynt-agent mynt-agent-commands
`;
}

export class HostingService {
  private constructor(
    private readonly db: Db,
    readonly provider: HostingProvider | DirectHostingProvider | null,
    readonly config: HostingConfig | null,
    private readonly sourceToken: (developerId: string, repository: string) => Promise<string | null>,
    readonly meter: UsageMeter,
  ) {}

  static async open(
    db: Db,
    provider: HostingProvider | DirectHostingProvider | null,
    config: HostingConfig | null,
    sourceToken: (developerId: string, repository: string) => Promise<string | null> = async () => null,
  ) {
    await db.exec(TABLES);
    return new HostingService(db, provider, config, sourceToken, await UsageMeter.open(db));
  }

  // ---- releases: what a machine runs when Mynt keeps images (build-releases.ts) ----

  // Where the release key lives and where verified images are kept. Both set: machines run releases and never build.
  confidential: ConfidentialHost | null = null;
  imageStore: () => ImageStore | null = () => imageStoreFromEnv();
  // How long a machine's link to one archive works: long enough to fetch a large image, short enough to be useless later.
  static RELEASE_URL_SECONDS = 20 * 60;

  /** Whether this Mynt deploys by digest (it has an image store and a release key). */
  get deploysReleases() {
    return !!this.confidential && !!this.imageStore();
  }

  /**
   * The release of a verified build, checked now against Mynt's release key: its manifest's signature, its
   * provenance, its verification summary (the build passed), and that each stored image is the one they name. Null on
   * a Mynt that keeps no images. Throws, saying why, when this Mynt deploys by digest and the build can't be.
   */
  async releaseFor(buildId: string): Promise<DeployRelease | null> {
    if (!this.confidential || !this.imageStore()) return null;
    const short = buildId.slice(0, 8);
    const release = await getRelease(this.db, buildId);
    if (!release || (!release.stored && !release.manifest))
      throw new Error(`Build ${short} has no stored images: it was verified before Mynt built images once and kept them. Start a new build with continue_from this build; Mynt builds, signs and stores its images, and that build can go online`);
    const key = await releaseKey(this.confidential);
    const verdict = verifyRelease(release, key, { released: true });
    if (!verdict.ok) throw new Error(`Build ${short} can't go online from Mynt's image store: ${verdict.problems.join("; ")}${release.collected_at ? ". Start a new build with continue_from this build" : ""}`);
    if (!release.images.length) throw new Error(`Build ${short} ships no container image, so there is nothing to host`);
    return { release, key };
  }

  /** What to start, read from the release itself (the Compose file as it is in the verified source). */
  planRelease(d: DeployRelease): { composeFile: string | null; check: ComposeCheck | null } {
    const c = d.release.compose;
    if (!c) return { composeFile: null, check: null };
    const check = checkCompose(c.text);
    const missing = check.services.filter((s) => !d.release.images.some((i) => i.service === s));
    return { composeFile: c.file, check: missing.length ? { ...check, errors: [...check.errors, ...missing.map((s) => `${s}: the build's release has no image for this service`)] } : check };
  }

  private onlineRelease(d: DeployRelease): OnlineRelease {
    return {
      build_id: d.release.build_id,
      key_id: d.key.key_id,
      manifest_sha256: hash(d.release.manifest!),
      images: d.release.images.map((i) => ({ service: i.service, image_digest: i.image_id, archive_sha256: i.archive.sha256, archive_bytes: i.archive.size, tag: releaseTag(i.name, i.archive.sha256) })),
      verified_on_machine_at: null,
      loaded: null,
    };
  }

  // Each build that went online for an app, in order.
  private async wentOnline(appId: string, buildId: string, commitSha: string, release: unknown, how: "deploy" | "switch") {
    await this.db.query("INSERT INTO financial_products.hosted_releases (id, app_id, build_id, commit_sha, release, how) VALUES ($1, $2, $3, $4, $5, $6)", [
      randomUUID(),
      appId,
      buildId,
      commitSha,
      release == null ? null : typeof release === "string" ? release : JSON.stringify(release),
      how,
    ]);
  }

  /** The build that was online for the app before the one that is now: what rollback_deploy puts back. */
  async previousOnline(appId: string): Promise<{ build_id: string; commit_sha: string; went_online_at: string } | null> {
    const r = await this.one(
      `SELECT d.build_id::text AS build_id, d.commit_sha, d.went_online_at FROM financial_products.hosted_releases d
       WHERE d.app_id::text = $1 AND d.build_id <> COALESCE((SELECT build_id FROM financial_products.hosted_apps WHERE app_id::text = $1), '00000000-0000-0000-0000-000000000000'::uuid)
       ORDER BY d.went_online_at DESC LIMIT 1`,
      [appId],
    );
    return r ? { build_id: r.build_id as string, commit_sha: r.commit_sha as string, went_online_at: iso(r.went_online_at)! } : null;
  }

  /** The builds that went online for an app, newest first. */
  async onlineHistory(appId: string, limit = 10) {
    return (
      await this.db.query("SELECT build_id::text AS build_id, commit_sha, how, went_online_at, release FROM financial_products.hosted_releases WHERE app_id::text = $1 ORDER BY went_online_at DESC LIMIT $2", [appId, limit])
    ).rows.map((r) => ({ build_id: r.build_id as string, commit_sha: r.commit_sha as string, how: r.how as string, went_online_at: iso(r.went_online_at)!, from_image_store: r.release != null }));
  }

  // ---- what each hosted app's VM costs, over time (usage-meter.ts) ----

  private usdPerHour = () => Number(operationalSetting("FREESTYLE_USD_PER_HOUR") ?? 0.2);
  private async sampleVm(appId: string, vmId: string, fromZero = false) {
    if (!isDirect(this.provider)) return;
    const { seconds } = fromZero ? { seconds: 0 } : await this.provider.usage(vmId);
    const rate = this.usdPerHour();
    await this.meter.record("hosting", vmId, appId, seconds, (s) => (s / 3600) * rate, { fromZero });
  }

  // Every hosted app's VM, once. Only a direct provider (a VM per app) reports run time; recording starts with it.
  async sampleUsage() {
    if (!isDirect(this.provider)) return;
    await this.meter.start("hosting");
    // A second copy being tested beside the serving one runs on a VM of its own: its time counts for the app too.
    const rows = (
      await this.db.query(
        `SELECT app_id::text AS app_id, vm_id FROM financial_products.hosted_apps WHERE vm_id IS NOT NULL
         UNION SELECT app_id::text, vm_id FROM financial_products.hosted_candidates WHERE vm_id IS NOT NULL AND status IN ('deploying', 'running')`,
      )
    ).rows as { app_id: string; vm_id: string }[];
    for (const r of rows) await this.sampleVm(r.app_id, r.vm_id).catch((e) => console.error(`Hosting usage of ${r.app_id}: ${(e as Error).message}`));
    // Whatever an earlier switch or a failed copy left behind and couldn't remove then.
    await this.cleanupCopies().catch((e) => console.error(`Hosting cleanup: ${(e as Error).name}`));
  }

  private usageTimer: NodeJS.Timeout | null = null;
  startUsageWorker(intervalMs = usageSampleMs()) {
    if (this.usageTimer || !isDirect(this.provider)) return;
    this.usageTimer = serialLoop(() => this.sampleUsage(), intervalMs, "hosting usage");
  }
  stopUsageWorker() {
    if (this.usageTimer) clearInterval(this.usageTimer);
    this.usageTimer = null;
  }

  get enabled() {
    return Boolean(this.provider && this.config);
  }

  private async one(sql: string, params: unknown[] = []) {
    return (await this.db.query(sql, params)).rows[0] as Record<string, unknown> | undefined;
  }

  async tenantOf(developerId: string): Promise<Tenant | undefined> {
    const r = await this.one("SELECT * FROM financial_products.hosting_tenants WHERE developer_id = $1", [developerId]);
    return r && toTenant(r);
  }

  // The tenant whose VM runs the app, whoever that is.
  async tenantHostingApp(appId: string): Promise<Tenant | undefined> {
    const r = await this.one(
      "SELECT t.* FROM financial_products.hosting_tenants t JOIN financial_products.hosted_apps h ON h.tenant_id = t.id WHERE h.app_id::text = $1",
      [appId],
    );
    return r && toTenant(r);
  }

  async tenants(): Promise<Tenant[]> {
    return (await this.db.query("SELECT * FROM financial_products.hosting_tenants ORDER BY created_at")).rows.map((r) => toTenant(r as Record<string, unknown>));
  }

  async hostedApps(tenantId?: string): Promise<HostedApp[]> {
    const rows = tenantId
      ? (await this.db.query("SELECT * FROM financial_products.hosted_apps WHERE tenant_id = $1 ORDER BY port", [tenantId])).rows
      : (await this.db.query("SELECT * FROM financial_products.hosted_apps ORDER BY tenant_id, port")).rows;
    return rows.map((r) => toHostedApp(r as Record<string, unknown>));
  }

  async tenantOfWorkspace(workspaceId: string): Promise<Tenant | undefined> {
    const r = await this.one("SELECT * FROM financial_products.hosting_tenants WHERE workspace_id::text = $1", [workspaceId]);
    return r && toTenant(r);
  }

  // A workspace's hosting (its apps' VMs), booting with a one-time bootstrap token (valid an hour).
  async provisionWorkspace(workspaceId: string): Promise<Tenant> {
    return this.provisionFor("workspace_id", workspaceId);
  }

  // A developer's own hosting: what came before workspaces (new apps' hosting is their workspace's).
  async provision(developerId: string): Promise<Tenant> {
    return this.provisionFor("developer_id", developerId);
  }

  private async provisionFor(column: "developer_id" | "workspace_id", key: string): Promise<Tenant> {
    if (!this.provider || !this.config) throw new Error("Hosting isn't configured on this deployment");
    const find = async () => {
      const r = await this.one(`SELECT * FROM financial_products.hosting_tenants WHERE ${column} = $1`, [key]);
      return r && toTenant(r);
    };
    const existing = await find();
    if (existing && existing.status !== "failed") return existing;
    if (existing) await this.db.query("DELETE FROM financial_products.hosting_tenants WHERE id = $1", [existing.id]);
    const id = randomUUID();
    if (isDirect(this.provider)) {
      await this.db.query(`INSERT INTO financial_products.hosting_tenants (id, ${column}, provider, status) VALUES ($1, $2, $3, 'running')`, [id, key, this.provider.name]);
      return (await find())!;
    }
    const bootstrap = randomBytes(24).toString("base64url");
    await this.db.query(
      `INSERT INTO financial_products.hosting_tenants (id, ${column}, provider, status, bootstrap_hash, bootstrap_expires_at)
       VALUES ($1, $2, $3, 'provisioning', $4, now() + interval '1 hour')`,
      [id, key, this.provider.name, hash(bootstrap)],
    );
    try {
      const vm = await this.provider.createVm({
        name: `mynt-tenant-${id.slice(0, 8)}`,
        region: this.config.region,
        size: this.config.size,
        userData: tenantUserData(this.config, bootstrap),
        tags: ["mynt-tenant"],
      });
      await this.db.query("UPDATE financial_products.hosting_tenants SET vm_id = $2, updated_at = now() WHERE id = $1", [id, vm.id]);
    } catch (e) {
      await this.db.query("UPDATE financial_products.hosting_tenants SET status = 'failed', error = $2, updated_at = now() WHERE id = $1", [id, (e as Error).message.slice(0, 500)]);
    }
    return (await find())!;
  }

  // Ends the current VM logins to a tenant (someone left the workspace it serves): whoever still may, logs in again.
  // The current VM logins of these tenants that are this person's.
  async loginsHeldBy(userId: string, tenantIds: string[]): Promise<{ tenant_id: string; identity: string }[]> {
    if (!tenantIds.length) return [];
    return (
      await this.db.query(
        "SELECT id::text AS tenant_id, access_identity AS identity FROM financial_products.hosting_tenants WHERE access_granted_to = $1 AND access_identity IS NOT NULL AND id::text = ANY($2)",
        [userId, tenantIds],
      )
    ).rows as { tenant_id: string; identity: string }[];
  }

  // Revokes one login; throws unless the provider confirmed it's ended (one it no longer has counts: already gone). The
  // tenant's record is cleared only if it's still that login.
  async revokeLogin(tenantId: string, identity: string): Promise<void> {
    if (isDirect(this.provider)) await this.provider.revokeAccess(identity);
    await this.db.query(
      "UPDATE financial_products.hosting_tenants SET access_identity = NULL, access_granted_to = NULL, updated_at = now() WHERE id::text = $1 AND access_identity = $2",
      [tenantId, identity],
    );
  }

  // Throws when the provider didn't confirm, keeping the record so a retry revokes it.
  async revokeVmAccess(tenant: Tenant): Promise<boolean> {
    const prev = (await this.one("SELECT access_identity FROM financial_products.hosting_tenants WHERE id = $1", [tenant.id]))?.access_identity as string | null;
    if (!prev) return false;
    if (isDirect(this.provider)) await this.provider.revokeAccess(prev);
    await this.db.query("UPDATE financial_products.hosting_tenants SET access_identity = NULL, updated_at = now() WHERE id = $1 AND access_identity = $2", [tenant.id, prev]);
    return true;
  }

  // The tenants whose VMs run any of these apps.
  async tenantsHosting(appIds: string[]): Promise<Tenant[]> {
    if (!appIds.length) return [];
    const rows = (
      await this.db.query(
        "SELECT DISTINCT t.* FROM financial_products.hosting_tenants t JOIN financial_products.hosted_apps h ON h.tenant_id = t.id WHERE h.app_id::text = ANY($1)",
        [appIds],
      )
    ).rows as Record<string, unknown>[];
    return rows.map(toTenant);
  }

  // Each hosted app has a VM of its own: the edge can then add that app's key, and only that app's, to its calls
  // to Mynt. First boot installs gVisor from its pinned, checksummed release (the only host it may reach then).
  private async appVm(p: DirectHostingProvider, hosted: HostedApp, ref: CopyRef = servingRef(hosted.app_id)): Promise<{ vmId: string; runtime: string }> {
    const row = await this.one(`SELECT vm_id, runtime FROM financial_products.${ref.table} WHERE ${ref.key} = $1`, [ref.id]);
    if (row?.vm_id) return { vmId: row.vm_id as string, runtime: String(row.runtime ?? "runc") };
    // A second copy gets a VM of its own, named for the address it answers at.
    const vm = await p.createVm(`mynt-a-${hosted.app_id.slice(0, 8)}${ref.table === "hosted_candidates" ? `-${hosted.address_tag}` : ""}`);
    await this.db.query(`UPDATE financial_products.${ref.table} SET vm_id = $2 WHERE ${ref.key} = $1`, [ref.id, vm.id]);
    // A new machine: its run time counts from zero.
    await this.sampleVm(hosted.app_id, vm.id, true).catch(() => undefined);
    await p.setEgress(vm.id, [GVISOR_HOST]);
    const r = await p.run(vm.id, DIRECT_SETUP, { timeoutMs: 240_000 });
    if (r.exitCode !== 0) throw new Error(`VM setup failed: ${boxOutput(r.stderr || r.stdout).slice(-300)}`);
    const runtime = /runtime: runsc/.test(r.stdout) ? "runsc" : "runc";
    await this.db.query(`UPDATE financial_products.${ref.table} SET runtime = $2 WHERE ${ref.key} = $1`, [ref.id, runtime]);
    return { vmId: vm.id, runtime };
  }

  private async appVms(tenantId: string): Promise<{ app_id: string; vm_id: string }[]> {
    return (await this.db.query("SELECT app_id, vm_id FROM financial_products.hosted_apps WHERE tenant_id = $1 AND vm_id IS NOT NULL", [tenantId])).rows as {
      app_id: string;
      vm_id: string;
    }[];
  }

  private appKey(row: Record<string, unknown> | undefined) {
    const stored = String(row?.app_key_sealed ?? "");
    const sandbox = stored.endsWith(":sandbox");
    return { key: open(stored.replace(/:(sandbox|live)$/, ""), sandbox), sandbox };
  }

  // Reads the app's compose file at the verified commit (if it has one) and checks it. GitHub is asked with the
  // developer's read-only token for that repository.
  githubFetch: typeof fetch = (...a) => fetch(...a);
  async planSource(developerId: string, repository: string, commitSha: string): Promise<{ composeFile: string | null; check: ComposeCheck | null }> {
    const token = await this.sourceToken(developerId, repository);
    for (const file of COMPOSE_FILES) {
      const res = await this.githubFetch(`https://api.github.com/repos/${repository}/contents/${file}?ref=${commitSha}`, {
        headers: { Accept: "application/vnd.github.raw+json", "X-GitHub-Api-Version": "2022-11-28", ...(token ? { Authorization: `Bearer ${token}` } : {}) },
        signal: AbortSignal.timeout(15_000),
      });
      if (res.status === 404) continue;
      if (!res.ok) throw new Error(`Couldn't read ${file} from ${repository}: GitHub said ${res.status}`);
      return { composeFile: file, check: checkCompose(await res.text()) };
    }
    return { composeFile: null, check: null };
  }

  // Where an app is served. `tag`: a copy that went online beside another answers at an address of its own (the tag
  // starts with a digit, which a service's expose name never does, so the two can't name the same address).
  appDomain(appId: string, expose = "web", tag: string | null = null) {
    const label = [appId.slice(0, 8), ...(tag ? [tag] : []), ...(expose === "web" ? [] : [expose])].join("-");
    if (this.config?.appsDomain) return `${label}.${this.config.appsDomain}`;
    return isDirect(this.provider) ? `mynt-${label}.style.dev` : null;
  }

  // Runs a script on a direct VM as a detached job and waits for it, so a long build isn't cut off at the
  // provider's per-command limit. Secrets go in env; the script text holds none.
  jobPollMs = 5_000;
  static TRANSIENT_GRACE_MS = defaultGraceMs();
  private transient = new GraceTracker(() => HostingService.TRANSIENT_GRACE_MS);
  private async runJob(p: DirectHostingProvider, vmId: string, script: string, env: Record<string, string>, timeoutMs = 30 * 60_000) {
    const job = `job-${randomUUID().slice(0, 8)}`;
    const dir = "$HOME/.mynt-jobs";
    const started = await p.run(
      vmId,
      `mkdir -p ${dir} && printf '%s' "$JOB_SCRIPT" > ${dir}/${job}.sh && (nohup bash ${dir}/${job}.sh > ${dir}/${job}.log 2>&1; echo $? > ${dir}/${job}.exit) >/dev/null 2>&1 & echo started`,
      { env: { ...env, JOB_SCRIPT: script }, timeoutMs: 30_000 },
    );
    if (started.exitCode !== 0) return { exitCode: started.exitCode, output: `${started.stdout}${started.stderr}` };
    const until = Date.now() + timeoutMs;
    for (;;) {
      await new Promise((r) => setTimeout(r, this.jobPollMs));
      let r: { stdout: string };
      try {
        r = await p.run(vmId, `cat ${dir}/${job}.exit 2>/dev/null || echo running`, { timeoutMs: 30_000 });
        this.transient.clear(job);
      } catch (e) {
        // The job keeps running on the VM through the provider's passing 5xx or dropped connection: keep polling.
        if (this.transient.rideOut(job, e) && Date.now() < until) continue;
        throw new Error(failureMessage(e));
      }
      const state = r.stdout.trim();
      if (state !== "running" || Date.now() >= until) {
        const log = await p.run(vmId, `tail -c 8000 ${dir}/${job}.log 2>/dev/null; rm -f ${dir}/${job}.*`, { timeoutMs: 30_000 });
        return { exitCode: state === "running" ? null : Number(state), output: log.stdout };
      }
    }
  }

  // An app's VM reaches exactly its allowlist; calls to Mynt's API get the app's key added at the edge.
  // `during`: hosts allowed only while a deploy runs (the image store), dropped again when it has ended.
  private async syncEgress(p: DirectHostingProvider, vmId: string, ref: CopyRef, during: string[] = []) {
    const row = await this.one(`SELECT egress, app_key_sealed FROM financial_products.${ref.table} WHERE ${ref.key} = $1`, [ref.id]);
    const hosts = [...(((typeof row?.egress === "string" ? JSON.parse(row.egress) : row?.egress) ?? []) as string[]), ...during];
    const mynt = this.config?.publicUrl ? new URL(this.config.publicUrl).host : null;
    const inject = mynt ? { [mynt]: { [EDGE_KEY_HEADER]: this.appKey(row).key } } : {};
    await p.setEgress(vmId, [...new Set(hosts)].filter((h) => h !== mynt).sort(), inject);
  }

  // Runs a release on the VM (nothing is built there), or, on a Mynt that keeps no images, builds and runs the
  // verified commit. Secrets and the store's links travel as the job's environment, never its text.
  private async deployDirect(
    p: DirectHostingProvider,
    tenant: Tenant,
    hosted: HostedApp,
    appKey: string,
    sandbox: boolean,
    plan: { composeFile: string | null; check: ComposeCheck | null },
    settings: Record<string, string> = {},
    ref: CopyRef = servingRef(hosted.app_id),
    release: DeployRelease | null = null,
  ) {
    const second = ref.table === "hosted_candidates";
    // The serving copy stops with the reason. A second copy that didn't start is removed, VM and all: the copy that
    // serves is untouched by it.
    const fail = async (message: string) => {
      if (!second) return void (await this.db.query("UPDATE financial_products.hosted_apps SET status = 'stopped', error = $2, updated_at = now() WHERE app_id = $1", [hosted.app_id, message.slice(0, 1000)]));
      await this.db.query("UPDATE financial_products.hosted_candidates SET status = 'failed', error = $2, app_key_sealed = '', updated_at = now() WHERE id = $1 AND status = 'deploying'", [ref.id, message.slice(0, 1000)]);
      await this.cleanupCopies().catch(() => undefined);
    };
    let closeStore: () => Promise<unknown> = async () => undefined;
    try {
      const { vmId, runtime } = await this.appVm(p, hosted, ref);
      const services = hosted.services ?? [];
      const origin = this.config?.publicUrl ?? "";
      const store = release ? this.imageStore() : null;
      if (release && !store) return void (await fail("Mynt's image store isn't set up any more, so the release can't be fetched"));
      // The machine reaches the image store only while this deploy runs.
      await this.syncEgress(p, vmId, ref, store ? [store.host] : []);
      if (store) closeStore = () => this.syncEgress(p, vmId, ref).catch(() => undefined);
      const token = release ? null : await this.sourceToken(hosted.deployed_by ?? tenant.developer_id ?? "", hosted.repository);
      const links: string[] = [];
      let how: Record<string, string>;
      if (release && store) {
        const online = this.onlineRelease(release);
        const tags = Object.fromEntries(release.release.images.map((i) => [i.service, releaseTag(i.name, i.archive.sha256)]));
        const compose = release.release.compose ? releaseCompose(release.release.compose.text, tags) : null;
        if (compose?.errors.length) return void (await fail(`The release's compose file can't be run: ${compose.errors.join("; ")}`));
        const lines: string[] = [];
        for (const i of release.release.images) {
          const url = await store.downloadUrl(i.archive.key, HostingService.RELEASE_URL_SECONDS);
          links.push(url);
          lines.push(`${i.archive.sha256} ${i.archive.file} ${releaseTag(i.name, i.archive.sha256)} ${url}`);
        }
        how = {
          RELEASE_ID: online.manifest_sha256.slice(0, 16),
          RELEASE_MANIFEST: release.release.manifest!,
          RELEASE_SIGNATURE: release.release.manifest_signature!.signature,
          RELEASE_PUBLIC_KEY: release.key.pem,
          RELEASE_IMAGES: lines.join("\n"),
          COMPOSE_TEXT: compose?.text ?? "",
        };
      } else {
        how = {
          SHA: hosted.commit_sha,
          SOURCE_URL: `https://api.github.com/repos/${hosted.repository}/tarball/${hosted.commit_sha}`,
          SOURCE_TOKEN: token ?? "",
          COMPOSE_FILE_NAME: plan.composeFile ?? "",
        };
      }
      const r = await this.runJob(p, vmId, release ? DIRECT_DEPLOY_RELEASE : DIRECT_DEPLOY, {
        RUNTIME: runtime,
        NAME: containerName(hosted.app_id),
        PORT: String(hosted.port),
        ...how,
        COMPOSE_OVERRIDE: plan.check ? composeOverride(plan.check, Object.fromEntries(services.map((x) => [x.expose, x.port])), runtime, true) : "",
        // The app never holds its key: SDKs get a placeholder of the right shape, and the edge adds the real one.
        MYNT_API_KEY: edgePlaceholder(sandbox),
        MYNT_BASE_URL: `${origin}/v1`,
        MYNT_API_BASE: `${origin}/v1`,
        MYNT_API_ORIGIN: origin,
        // The app's own hosted settings (its vendor signing secret): in the job's environment like the rest, never its text.
        ...settings,
      });
      // The deploy has ended, however it ended: the image store is off the machine's allowlist again.
      await closeStore();
      closeStore = async () => undefined;
      const shown = boxOutput(r.output, [appKey, token ?? "", ...links, ...Object.values(settings)]);
      if (r.exitCode !== 0) {
        // A release the machine refused says which check failed (DIRECT_DEPLOY_RELEASE); nothing was started.
        const refused = release ? shown.match(/^refused: .*$/m)?.[0] : null;
        return void (await fail(refused ? `The machine refused the release and started nothing: ${refused.slice(9)}` : shown.slice(-1000) || (release ? "The deploy was killed by its time limit" : "The build was killed by its time limit")));
      }
      let online: OnlineRelease | null = null;
      if (release) {
        // What the machine says it verified and loaded, beside what Mynt handed it.
        const loaded = [...r.output.matchAll(/^image (\S+) ([0-9a-f]{64}) (\S+)$/gm)].map((m) => ({ tag: m[1], archive_sha256: m[2], image_id: m[3] }));
        online = { ...this.onlineRelease(release), verified_on_machine_at: /^verified Mynt's signature on the release manifest$/m.test(r.output) ? new Date().toISOString() : null, loaded: loaded.length ? loaded : null };
        if (!online.verified_on_machine_at || loaded.length !== release.release.images.length) return void (await fail("The machine didn't report verifying the release's signature and loading every image, so the deploy doesn't count"));
      }
      for (const x of services.length ? services : [{ port: hosted.port, domain: this.appDomain(hosted.app_id, "web", hosted.address_tag ?? null) }]) if (x.domain) await p.setRoute(vmId, x.domain, x.port);
      // A second copy that was dropped while it deployed stays dropped.
      const ran = await this.db.query(
        `UPDATE financial_products.${ref.table} SET status = 'running', error = NULL, release = $3, updated_at = now() WHERE ${ref.key} = $1 AND commit_sha = $2${second ? " AND status = 'deploying'" : ""} RETURNING build_id::text AS build_id`,
        [ref.id, hosted.commit_sha, online ? JSON.stringify(online) : null],
      );
      // The serving copy is online from this moment (a second copy is recorded when it is switched to).
      if (!second && ran.rows.length) await this.wentOnline(hosted.app_id, hosted.build_id, hosted.commit_sha, online, "deploy");
    } catch (e) {
      await closeStore();
      await fail((e as Error).message);
    }
  }

  // Machine time and its estimated cost, for the developer and admins.
  async usage(tenant: Tenant, usdPerHour = Number(operationalSetting("FREESTYLE_USD_PER_HOUR") ?? 0.2)) {
    if (!isDirect(this.provider)) return null;
    let seconds = 0;
    const vms = await this.appVms(tenant.id);
    for (const v of vms) seconds += (await this.provider.usage(v.vm_id).catch(() => ({ seconds: 0 }))).seconds;
    return { vms: vms.length, hours: Math.round((seconds / 3600) * 100) / 100, usd_estimate: Math.round((seconds / 3600) * usdPerHour * 100) / 100, usd_per_hour: usdPerHour };
  }

  // Logins for the developer on each of their apps' VMs (their Linux user, in the docker group, no sudo); the
  // previous ones are revoked. The apps' keys aren't on the VMs, so a login never exposes them.
  async vmAccess(tenant: Tenant, hours = 8, grantedTo: string | null = null) {
    if (!isDirect(this.provider)) throw new Error("Direct VM access needs a direct hosting provider");
    if (tenant.status !== "running") throw new Error(`Your hosting is ${tenant.status}`);
    const vms = await this.appVms(tenant.id);
    if (!vms.length) throw new Error("None of your apps has a VM yet: deploy one first");
    const prev = (await this.one("SELECT access_identity FROM financial_products.hosting_tenants WHERE id = $1", [tenant.id]))?.access_identity as string | null;
    // The last login ends before a new one is given: if the provider can't confirm that, no new login either (so no
    // login is ever left behind unrecorded); try again shortly.
    if (prev)
      try {
        await this.provider.revokeAccess(prev);
      } catch {
        throw new Error("The VMs' last login couldn't be ended just now, so no new one is given; try again shortly");
      }
    await this.db.query("UPDATE financial_products.hosting_tenants SET access_identity = NULL, access_granted_to = NULL, updated_at = now() WHERE id = $1 AND access_identity = $2", [
      tenant.id,
      prev,
    ]);
    const grant = await this.provider.grantAccess(
      vms.map((v) => v.vm_id),
      "developer",
      new Date(Date.now() + hours * 3600e3),
    );
    await this.db.query("UPDATE financial_products.hosting_tenants SET access_identity = $2, access_granted_to = $3, updated_at = now() WHERE id = $1", [tenant.id, grant.identity, grantedTo]);
    return { logins: vms.map((v) => ({ app_id: v.app_id, ssh: grant.ssh[v.vm_id] })), expires_at: grant.expires_at };
  }

  // A booting VM registers its WireGuard key with its one-time token; it gets its tunnel address and agent token.
  async bootstrap(token: string, wgPublicKey: string) {
    if (!this.provider || !this.config) throw new Error("Hosting isn't configured on this deployment");
    if (isDirect(this.provider)) return null;
    if (!/^[A-Za-z0-9+/]{43}=$/.test(wgPublicKey)) throw new Error("wg_public_key must be a WireGuard public key");
    const r = await this.one(
      "SELECT * FROM financial_products.hosting_tenants WHERE bootstrap_hash = $1 AND bootstrap_expires_at > now() AND status = 'provisioning'",
      [hash(token)],
    );
    if (!r) return null;
    const used = (await this.db.query("SELECT tunnel_index FROM financial_products.hosting_tenants WHERE tunnel_index IS NOT NULL ORDER BY tunnel_index")).rows.map((x) => Number((x as { tunnel_index: number }).tunnel_index));
    let index = 0;
    while (used.includes(index)) index++;
    const agent = randomBytes(32).toString("base64url");
    await this.db.query(
      `UPDATE financial_products.hosting_tenants SET status = 'running', tunnel_index = $2, wg_public_key = $3, agent_hash = $4,
         bootstrap_hash = NULL, bootstrap_expires_at = NULL, updated_at = now() WHERE id = $1`,
      [r.id, index, wgPublicKey, hash(agent)],
    );
    if (r.vm_id) await this.provider.lockDown(r.vm_id as string, this.config.gatewayIp, Number(this.config.gatewayEndpoint.split(":")[1] ?? 51820));
    return { tunnel_ip: tunnelIp(index)!, gateway_tunnel_ip: GATEWAY_TUNNEL_IP, agent_token: agent };
  }

  async tenantByAgent(token: string): Promise<Tenant | undefined> {
    const r = await this.one("SELECT * FROM financial_products.hosting_tenants WHERE agent_hash = $1", [hash(token)]);
    return r && toTenant(r);
  }

  // Runs an app's verified commit on its developer's VM, with a dedicated app key kept sealed.
  async deploy(
    tenant: Tenant,
    app: { id: string },
    build: { id: string; repository: string; commit_sha: string },
    appKey: string,
    sandbox: boolean,
    egress: string[] = [],
    plan: { composeFile: string | null; check: ComposeCheck | null } = { composeFile: null, check: null },
    deployedBy: string | null = null,
    // Hosted settings only Mynt may hand the app (HOSTED_SETTINGS): today its vendor signing secret.
    settings: Record<string, string> = {},
    // The build's release (releaseFor): the machine runs its images by digest and builds nothing. Null only on a
    // Mynt that keeps no images.
    release: DeployRelease | null = null,
  ): Promise<HostedApp> {
    const unknown = Object.keys(settings).filter((k) => !HOSTED_SETTINGS.includes(k));
    if (unknown.length) throw new Error(`Not a hosted setting: ${unknown.join(", ")}`);
    if (release && release.release.build_id !== build.id) throw new Error("The release isn't this build's");
    if (!release && this.deploysReleases) throw new Error("This Mynt runs releases from its image store: a build goes online by its release, never by building on the machine");
    if (plan.check?.errors.length) throw new Error(`The compose file isn't accepted: ${plan.check.errors.join("; ")}`);
    if (plan.composeFile && !isDirect(this.provider)) throw new Error("Compose apps need direct hosting (Freestyle)");
    if (release && !isDirect(this.provider) && release.release.images.length !== 1) throw new Error("The gateway mode runs one container per app");
    // Deploying in place replaces the serving copy, so a second copy still being tested beside it is dropped.
    await this.dropCandidate(app.id, "A newer deploy replaced it");
    const free = await this.freePorts(tenant.id, app.id);
    // A copy that was switched to keeps the address it has.
    const tag = ((await this.one("SELECT address_tag FROM financial_products.hosted_apps WHERE app_id = $1", [app.id]))?.address_tag as string | null | undefined) ?? null;
    const services: HostedService[] = (plan.check?.exposed ?? []).map((e) => ({ service: e.service, expose: e.expose, port: free(), domain: this.appDomain(app.id, e.expose, tag) }));
    const port = services[0]?.port ?? free();
    const r = await this.one(
      `INSERT INTO financial_products.hosted_apps (app_id, tenant_id, build_id, repository, commit_sha, port, app_key_sealed, status, deployed_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'deploying', $8)
       ON CONFLICT (app_id) DO UPDATE SET tenant_id = EXCLUDED.tenant_id, build_id = EXCLUDED.build_id, repository = EXCLUDED.repository,
         commit_sha = EXCLUDED.commit_sha, app_key_sealed = EXCLUDED.app_key_sealed, deployed_by = EXCLUDED.deployed_by, status = 'deploying', updated_at = now()
       RETURNING *`,
      [app.id, tenant.id, build.id, build.repository, build.commit_sha, port, seal(appKey, sandbox) + (sandbox ? ":sandbox" : ":live"), deployedBy],
    );
    void r;
    // Under direct hosting what is online is recorded when the machine has verified and loaded it. The gateway's
    // agent reconciles on its own, so there the release is recorded as handed over.
    const direct = isDirect(this.provider);
    const hosted = toHostedApp(
      (await this.one(
        "UPDATE financial_products.hosted_apps SET egress = $2, error = NULL, compose_file = $3, services = $4, release = CASE WHEN $6 THEN release ELSE $5::jsonb END WHERE app_id = $1 RETURNING *",
        [app.id, JSON.stringify(egress), plan.composeFile, services.length ? JSON.stringify(services) : null, !direct && release ? JSON.stringify(this.onlineRelease(release)) : null, direct],
      ))!,
    );
    if (isDirect(this.provider)) this.pending = this.deployDirect(this.provider, tenant, hosted, appKey, sandbox, plan, settings, servingRef(app.id), release);
    else await this.wentOnline(app.id, build.id, build.commit_sha, release ? this.onlineRelease(release) : null, "deploy");
    return hosted;
  }

  // The next free ports on a tenant, past those its other apps hold (and second copies of them being tested, which
  // take the app's place when they are switched to).
  private async freePorts(tenantId: string, appId: string) {
    const ports = (await this.hostedApps(tenantId)).filter((h) => h.app_id !== appId).flatMap((h) => [h.port, ...(h.services ?? []).map((x) => x.port)]);
    for (const c of (await this.db.query("SELECT port, services FROM financial_products.hosted_candidates WHERE tenant_id = $1 AND app_id <> $2 AND status IN ('deploying', 'running')", [tenantId, appId])).rows)
      ports.push(Number(c.port), ...parsed<HostedService[]>(c.services, []).map((x) => x.port));
    return () => {
      let n = 9000;
      while (ports.includes(n)) n++;
      ports.push(n);
      return n;
    };
  }

  // ---- a second copy beside the one serving ----
  //
  // For an app that others call (a service, services.ts): the build put online must not take over until Mynt has
  // tested it. deployCandidate puts it online on a VM of its own, at an address of its own, while the serving copy
  // goes on answering. promoteCandidate then makes it the serving copy in one transaction (with whatever points at
  // it), and the copy that served until then is removed once calls in flight to it have had time to finish;
  // dropCandidate removes the second copy instead, and the serving one never noticed. Direct hosting only: the
  // gateway mode has one VM per tenant and one container per app.

  // How long the copy that served until a switch stays up for calls already in flight to it (a vendor call may take
  // ten seconds).
  drainMs = 15_000;

  async candidate(id: string): Promise<HostedCandidate | undefined> {
    const r = await this.one("SELECT * FROM financial_products.hosted_candidates WHERE id::text = $1", [id]);
    return r && toCandidate(r);
  }

  // An app's second copies, newest first: the one being tested, and those that were switched to, failed or removed.
  async candidatesOf(appId: string, limit = 20): Promise<HostedCandidate[]> {
    return (await this.db.query("SELECT * FROM financial_products.hosted_candidates WHERE app_id::text = $1 ORDER BY created_at DESC LIMIT $2", [appId, limit])).rows.map((r) => toCandidate(r as Record<string, unknown>));
  }

  async deployCandidate(
    tenant: Tenant,
    app: { id: string },
    build: { id: string; repository: string; commit_sha: string },
    appKey: string,
    sandbox: boolean,
    egress: string[] = [],
    plan: { composeFile: string | null; check: ComposeCheck | null } = { composeFile: null, check: null },
    deployedBy: string | null = null,
    settings: Record<string, string> = {},
    release: DeployRelease | null = null,
  ): Promise<HostedCandidate> {
    const p = this.provider;
    if (!isDirect(p)) throw new Error("A second copy beside the one serving needs direct hosting: the gateway mode runs one container per app on one VM");
    const unknown = Object.keys(settings).filter((k) => !HOSTED_SETTINGS.includes(k));
    if (unknown.length) throw new Error(`Not a hosted setting: ${unknown.join(", ")}`);
    if (release && release.release.build_id !== build.id) throw new Error("The release isn't this build's");
    if (!release && this.deploysReleases) throw new Error("This Mynt runs releases from its image store: a build goes online by its release, never by building on the machine");
    if (plan.check?.errors.length) throw new Error(`The compose file isn't accepted: ${plan.check.errors.join("; ")}`);
    // One at a time: a newer build takes the place of one still being tested.
    await this.dropCandidate(app.id, "A newer build was put online in its place");
    const id = randomUUID();
    const tag = `0${id.slice(0, 8)}`;
    const free = await this.freePorts(tenant.id, app.id);
    const services: HostedService[] = (plan.check?.exposed ?? []).map((e) => ({ service: e.service, expose: e.expose, port: free(), domain: this.appDomain(app.id, e.expose, tag) }));
    const port = services[0]?.port ?? free();
    const row = (await this.one(
      `INSERT INTO financial_products.hosted_candidates (id, app_id, tenant_id, build_id, repository, commit_sha, port, app_key_sealed, status, egress, compose_file, services, address_tag, deployed_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'deploying', $9, $10, $11, $12, $13) RETURNING *`,
      [id, app.id, tenant.id, build.id, build.repository, build.commit_sha, port, seal(appKey, sandbox) + (sandbox ? ":sandbox" : ":live"), JSON.stringify(egress), plan.composeFile, services.length ? JSON.stringify(services) : null, tag, deployedBy],
    ))!;
    const copy: HostedApp = { app_id: app.id, tenant_id: tenant.id, build_id: build.id, repository: build.repository, commit_sha: build.commit_sha, port, status: "deploying", ...(services.length ? { services } : {}), address_tag: tag, ...(deployedBy ? { deployed_by: deployedBy } : {}), updated_at: iso(row.updated_at)! };
    this.pending = this.deployDirect(p, tenant, copy, appKey, sandbox, plan, settings, candidateRef(id), release);
    return toCandidate(row);
  }

  /**
   * The switch: the second copy becomes the one the app is served from. `apply` runs in the same transaction, so what
   * points at the copy (a service's offering and its signing secret) changes with it or not at all. Null when there
   * is nothing to switch (the copy isn't running any more, or the app was taken offline meanwhile).
   */
  async promoteCandidate(candidateId: string, apply: (tx: Pick<Db, "query">, c: HostedCandidate) => Promise<void> = async () => undefined): Promise<HostedCandidate | null> {
    const done = await inTransaction(this.db, async (tx) => {
      const c = (await tx.query("SELECT * FROM financial_products.hosted_candidates WHERE id = $1 AND status = 'running' FOR UPDATE", [candidateId])).rows[0] as Record<string, unknown> | undefined;
      if (!c) return null;
      const old = (await tx.query("SELECT vm_id, services, address_tag FROM financial_products.hosted_apps WHERE app_id = $1 FOR UPDATE", [c.app_id])).rows[0] as Record<string, unknown> | undefined;
      if (!old) return null;
      const routes = parsed<HostedService[]>(old.services, []).map((x) => x.domain);
      await tx.query(
        `UPDATE financial_products.hosted_apps SET tenant_id = $2, build_id = $3, repository = $4, commit_sha = $5, port = $6, app_key_sealed = $7, status = 'running', error = NULL, egress = $8,
           compose_file = $9, services = $10, vm_id = $11, runtime = $12, address_tag = $13, deployed_by = $14, release = $15, updated_at = now() WHERE app_id = $1`,
        [c.app_id, c.tenant_id, c.build_id, c.repository, c.commit_sha, c.port, c.app_key_sealed, c.egress == null ? null : JSON.stringify(parsed(c.egress, [])), c.compose_file, c.services == null ? null : JSON.stringify(parsed(c.services, [])), c.vm_id, c.runtime, c.address_tag, c.deployed_by, c.release == null ? null : JSON.stringify(parsed(c.release, null))],
      );
      // The copy is what the app is served from, from this moment: the same images it was tested on, by their digests.
      await tx.query("INSERT INTO financial_products.hosted_releases (id, app_id, build_id, commit_sha, release, how) VALUES ($1, $2, $3, $4, $5, 'switch')", [
        randomUUID(),
        c.app_id,
        c.build_id,
        c.commit_sha,
        c.release == null ? null : JSON.stringify(parsed(c.release, null)),
      ]);
      // The VM is the app's now. What served until this moment is kept by name, to be removed after the drain.
      await tx.query("UPDATE financial_products.hosted_candidates SET status = 'promoted', vm_id = NULL, app_key_sealed = '', replaced_vm_id = $2, replaced_routes = $3, updated_at = now() WHERE id = $1", [
        candidateId,
        old.vm_id ?? null,
        JSON.stringify(routes.length ? routes : [this.appDomain(c.app_id as string, "web", (old.address_tag as string | null) ?? null)]),
      ]);
      const promoted = toCandidate({ ...c, status: "promoted" });
      await apply(tx, promoted);
      return promoted;
    });
    if (!done) return null;
    await new Promise((r) => setTimeout(r, this.drainMs));
    await this.cleanupCopies().catch((e) => console.error(`Hosting cleanup after a switch: ${(e as Error).name}`));
    return done;
  }

  /** Removes an app's second copy, if one is deploying or being tested: its routes and its VM. The serving copy is untouched. */
  async dropCandidate(appId: string, why: string, to: "failed" | "removed" = "removed"): Promise<HostedCandidate | null> {
    const r = await this.one(
      "UPDATE financial_products.hosted_candidates SET status = $2, error = COALESCE(error, $3), app_key_sealed = '', updated_at = now() WHERE app_id::text = $1 AND status IN ('deploying', 'running') RETURNING *",
      [appId, to, why.slice(0, 1000)],
    );
    if (!r) return null;
    await this.cleanupCopies().catch((e) => console.error(`Hosting cleanup of a second copy: ${(e as Error).name}`));
    return toCandidate(r);
  }

  // Removes what second copies left behind: the VM and routes of one that failed or was dropped, and, after a switch,
  // the copy that served until then (once drainMs has passed). A removal the provider didn't confirm stays recorded
  // and is tried again (each deploy, each drop, and the usage worker's rounds), so no VM is left running unnoticed.
  async cleanupCopies(): Promise<void> {
    const p = this.provider;
    if (!isDirect(p)) return;
    const gone = (await this.db.query("SELECT id, app_id::text AS app_id, vm_id, services, address_tag FROM financial_products.hosted_candidates WHERE status IN ('failed', 'removed') AND vm_id IS NOT NULL")).rows;
    for (const c of gone) {
      const services = parsed<HostedService[]>(c.services, []);
      for (const domain of services.length ? services.map((x) => x.domain) : [this.appDomain(c.app_id as string, "web", c.address_tag as string)]) if (domain) await p.removeRoute(domain).catch(() => undefined);
      await this.sampleVm(c.app_id as string, c.vm_id as string).catch(() => undefined);
      try {
        await p.deleteVm(c.vm_id as string);
        await this.db.query("UPDATE financial_products.hosted_candidates SET vm_id = NULL WHERE id = $1", [c.id]);
      } catch {
        // kept, and tried again
      }
    }
    const replaced = (
      await this.db.query(
        "SELECT id, app_id::text AS app_id, replaced_vm_id, replaced_routes FROM financial_products.hosted_candidates WHERE status = 'promoted' AND replaced_vm_id IS NOT NULL AND updated_at <= now() - make_interval(secs => $1::double precision)",
        [this.drainMs / 1000],
      )
    ).rows;
    for (const c of replaced) {
      for (const domain of parsed<(string | null)[]>(c.replaced_routes, [])) if (domain) await p.removeRoute(domain).catch(() => undefined);
      await this.sampleVm(c.app_id as string, c.replaced_vm_id as string).catch(() => undefined);
      try {
        await p.deleteVm(c.replaced_vm_id as string);
        await this.db.query("UPDATE financial_products.hosted_candidates SET replaced_vm_id = NULL, replaced_routes = NULL WHERE id = $1", [c.id]);
      } catch {
        // kept, and tried again
      }
    }
  }

  async undeploy(appId: string): Promise<boolean> {
    // A second copy being tested goes with it: there is nothing left for it to take over from.
    await this.dropCandidate(appId, "The app was taken offline");
    const r = (await this.db.query("DELETE FROM financial_products.hosted_apps WHERE app_id = $1 RETURNING tenant_id, services, vm_id, address_tag", [appId])).rows[0] as
      | { tenant_id: string; services: unknown; vm_id: string | null; address_tag: string | null }
      | undefined;
    if (!r) return false;
    const services = ((typeof r.services === "string" ? JSON.parse(r.services) : r.services) ?? []) as HostedService[];
    const p = this.provider;
    if (isDirect(p)) {
      // Deleting the app's VM ends it, its rules (egress, the key) and its routes.
      for (const domain of services.length ? services.map((x) => x.domain) : [this.appDomain(appId, "web", r.address_tag ?? null)]) if (domain) await p.removeRoute(domain).catch(() => undefined);
      // Its last run time, before the VM (and its usage) goes.
      if (r.vm_id) await this.sampleVm(appId, r.vm_id).catch(() => undefined);
      if (r.vm_id) await p.deleteVm(r.vm_id).catch(() => undefined);
    }
    return true;
  }

  // The background deploy of a direct VM, for tests and the CLI to await.
  pending: Promise<unknown> = Promise.resolve();

  // The kill switch: off the gateway at once (peers, routes, allowlist) and powered off.
  async suspend(tenantId: string): Promise<Tenant | undefined> {
    const r = await this.one("UPDATE financial_products.hosting_tenants SET status = 'suspended', updated_at = now() WHERE id = $1 RETURNING *", [tenantId]);
    const p = this.provider;
    if (r && isDirect(p)) {
      for (const v of await this.appVms(tenantId)) await p.pause(v.vm_id).catch(() => undefined);
      // Second copies being tested are removed outright: nothing of a suspended tenant keeps running.
      for (const c of (await this.db.query("SELECT app_id::text AS app_id FROM financial_products.hosted_candidates WHERE tenant_id = $1 AND status IN ('deploying', 'running')", [tenantId])).rows)
        await this.dropCandidate(c.app_id as string, "The workspace's hosting was suspended");
    } else if (r?.vm_id && p && !isDirect(p)) await p.powerOff(r.vm_id as string).catch(() => undefined);
    return r && toTenant(r);
  }

  async resume(tenantId: string): Promise<Tenant | undefined> {
    const r = await this.one("UPDATE financial_products.hosting_tenants SET status = 'running', updated_at = now() WHERE id = $1 AND status = 'suspended' RETURNING *", [tenantId]);
    const p = this.provider;
    if (r && isDirect(p)) for (const v of await this.appVms(tenantId)) await p.start(v.vm_id).catch(() => undefined);
    else if (r?.vm_id && p && !isDirect(p)) await p.powerOn(r.vm_id as string).catch(() => undefined);
    return r && toTenant(r);
  }

  // What a VM's agent runs: each app at its verified commit, with a short-lived token to fetch it.
  async policy(tenant: Tenant, egressFor: (appId: string) => Promise<string[]>) {
    if (tenant.status !== "running") return { apps: [], status: tenant.status };
    const out = [];
    for (const h of await this.hostedApps(tenant.id)) {
      const row = await this.one("SELECT app_key_sealed FROM financial_products.hosted_apps WHERE app_id = $1", [h.app_id]);
      const stored = String(row?.app_key_sealed ?? "");
      const sandbox = stored.endsWith(":sandbox");
      const appKey = open(stored.replace(/:(sandbox|live)$/, ""), sandbox);
      // A release (this Mynt keeps images): the agent verifies and loads it, and builds nothing. The link to its
      // archive is minted for each answer and stops working within minutes.
      let release: Record<string, unknown> | null = null;
      const store = h.release ? this.imageStore() : null;
      if (h.release && store) {
        const full = await getRelease(this.db, h.release.build_id);
        const image = full?.images[0];
        if (full?.manifest && full.manifest_signature && this.confidential && image)
          release = {
            id: h.release.manifest_sha256.slice(0, 16),
            manifest: full.manifest,
            signature: full.manifest_signature.signature,
            public_key: (await releaseKey(this.confidential)).pem,
            image: { file: image.archive.file, sha256: image.archive.sha256, url: await store.downloadUrl(image.archive.key, HostingService.RELEASE_URL_SECONDS) },
          };
      }
      out.push({
        name: containerName(h.app_id),
        app_id: h.app_id,
        ...(release ? { release } : {}),
        commit_sha: h.commit_sha,
        source_url: `https://api.github.com/repos/${h.repository}/tarball/${h.commit_sha}`,
        source_token: await this.sourceToken(h.deployed_by ?? tenant.developer_id ?? "", h.repository),
        port: h.port,
        tunnel_ip: tenant.tunnel_ip,
        app_key: appKey,
        mynt_base_url: `${this.config?.publicUrl ?? ""}/v1`,
        egress: await egressFor(h.app_id),
      });
    }
    return { apps: out, status: tenant.status };
  }

  // A command for the developer's VM, against one of their app containers.
  async queueCommand(tenant: Tenant, appId: string, kind: HostingCommandKind, args: Record<string, unknown>, requestedBy: string): Promise<HostingCommand> {
    if (tenant.status !== "running") throw new Error(`Your VM is ${tenant.status}`);
    if (!(await this.hostedApps(tenant.id)).some((h) => h.app_id === appId)) throw new Error("That app isn't hosted on your VM");
    const id = randomUUID();
    await this.db.query(
      "INSERT INTO financial_products.hosting_commands (id, tenant_id, app_id, kind, args, status, requested_by) VALUES ($1, $2, $3, $4, $5, 'queued', $6)",
      [id, tenant.id, appId, kind, JSON.stringify(args), requestedBy],
    );
    const vmId = isDirect(this.provider) ? ((await this.one("SELECT vm_id FROM financial_products.hosted_apps WHERE app_id = $1", [appId]))?.vm_id as string | null) : null;
    if (isDirect(this.provider) && !vmId) {
      await this.db.query("UPDATE financial_products.hosting_commands SET status = 'running' WHERE id = $1", [id]);
      await this.finishCommand(tenant, id, null, "The app's VM isn't up yet");
    } else if (isDirect(this.provider) && vmId) {
      await this.db.query("UPDATE financial_products.hosting_commands SET status = 'running' WHERE id = $1", [id]);
      const timeout = Number(args.timeout_seconds ?? 60);
      const r = await this.provider
        .run(vmId, directCommand(kind, containerName(appId), args), {
          timeoutMs: (timeout + 5) * 1000,
          env: { ...(kind === "exec" ? { CMD: String(args.command) } : {}), SERVICE: String(args.service ?? "") },
        })
        .catch((e: Error) => ({ exitCode: null, stdout: "", stderr: e.message }));
      await this.finishCommand(tenant, id, r.exitCode, `${r.stdout}${r.stderr}`);
    }
    return (await this.command(id))!;
  }

  async command(id: string): Promise<HostingCommand | undefined> {
    const r = await this.one("SELECT * FROM financial_products.hosting_commands WHERE id = $1", [id]);
    return r && toCommand(r);
  }

  // The VM's agent claims what's queued for it; anything it hasn't picked up in two minutes expires.
  async claimCommands(tenant: Tenant) {
    await this.db.query(
      "UPDATE financial_products.hosting_commands SET status = 'expired', finished_at = now() WHERE tenant_id = $1 AND status IN ('queued', 'running') AND created_at < now() - interval '2 minutes'",
      [tenant.id],
    );
    const rows = (
      await this.db.query("UPDATE financial_products.hosting_commands SET status = 'running' WHERE tenant_id = $1 AND status = 'queued' RETURNING *", [tenant.id])
    ).rows.map((r) => toCommand(r as Record<string, unknown>));
    return rows.map((c) => ({ id: c.id, kind: c.kind, container: containerName(c.app_id), args: c.args }));
  }

  async finishCommand(tenant: Tenant, id: string, exitCode: number | null, output: string): Promise<boolean> {
    const r = await this.db.query(
      "UPDATE financial_products.hosting_commands SET status = 'done', exit_code = $3, output = $4, finished_at = now() WHERE id = $1 AND tenant_id = $2 AND status = 'running' RETURNING id",
      [id, tenant.id, exitCode, boxOutput(output)],
    );
    return r.rows.length > 0;
  }

  // Waits for the VM to report (it checks every few seconds).
  async waitForCommand(id: string, timeoutMs = 30_000, pollMs = 300): Promise<HostingCommand> {
    const until = Date.now() + timeoutMs;
    for (;;) {
      const c = (await this.command(id))!;
      if (c.status === "done" || c.status === "expired" || Date.now() >= until) return c;
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }

  // The gateway's WireGuard peers: running tenants only.
  async wireguardPeers(): Promise<string> {
    return (await this.tenants())
      .filter((t) => t.status === "running" && t.wg_public_key && t.tunnel_ip)
      .map((t) => `[Peer]\n# tenant ${t.id}\nPublicKey = ${t.wg_public_key}\nAllowedIPs = ${t.tunnel_ip}/32\n`)
      .join("\n");
  }

  // Where the edge sends each hosted app's traffic: <app>.<appsDomain> to the app on its tenant's tunnel address.
  async routes(): Promise<{ host: string; upstream: string }[]> {
    if (!this.config?.appsDomain || isDirect(this.provider)) return [];
    const running = new Map((await this.tenants()).filter((t) => t.status === "running").map((t) => [t.id, t]));
    return (await this.hostedApps())
      .filter((h) => running.has(h.tenant_id))
      .map((h) => ({ host: `${h.app_id.slice(0, 8)}.${this.config!.appsDomain}`, upstream: `${running.get(h.tenant_id)!.tunnel_ip}:${h.port}` }));
  }
}
