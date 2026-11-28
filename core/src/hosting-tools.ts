import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { HostingCommandKind } from "./boxes.js";
import { isDirect } from "./freestyle.js";
import type { DeployRelease, HostingService, OnlineRelease, Tenant } from "./hosting.js";
import { connectionApproval, requireApproved } from "./repo-approvals.js";
import { appProducts, buildTerms } from "./runtime.js";
import type { BuildService } from "./builds.js";
import type { App, Store, User } from "./store.js";
import { isProduction } from "./promotion-schema.js";
import { productionDeployBlockers } from "./promotions.js";
import { appRole, canSeeBuild, createdWorkspaces, memberApp, personalWorkspace, workspaceRole } from "./workspaces.js";
import { candidateSettings, conformanceAfterDeploy, serviceBuildBeside, serviceDeployed, serviceHostingRefusal, serviceOffline, serviceOperatorRefusal, serviceSettings, servingOffering, testCandidate } from "./services.js";
import type { VendorCallOptions } from "./vendor-call.js";

const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });
const fail = (error: string) => ({ ...json({ error }), isError: true });

// What tenant VMs need to build images from source, on a Mynt that keeps no images: GitHub (the verified commit),
// container and package registries. A machine that runs a release from Mynt's image store builds nothing and gets
// none of these.
export const BUILD_HOSTS = [
  "api.github.com",
  "codeload.github.com",
  "registry-1.docker.io",
  "auth.docker.io",
  "production.cloudflare.docker.com",
  "production.cloudfront.docker.com",
  "registry.npmjs.org",
  "pypi.org",
  "files.pythonhosted.org",
];

// Hosts a hosted app may reach: Mynt's own API and the hand-off hosts of the products it uses; and, when its machine
// builds it from source (`fromRelease` false), the build hosts. A release needs none of those: the image store is
// reached only while a deploy runs (hosting.ts) or, in the gateway mode, through the gateway's proxy.
export async function egressFor(store: Store, hosting: HostingService, appId: string, fromRelease = false): Promise<string[]> {
  const hosts = new Set<string>(fromRelease ? [] : BUILD_HOSTS);
  const images = fromRelease && !isDirect(hosting.provider) ? hosting.imageStore() : null;
  if (images) hosts.add(images.host);
  if (hosting.config) hosts.add(new URL(hosting.config.publicUrl).host);
  const app = await store.getApp(appId);
  if (app) {
    for (const p of await appProducts(store, app)) {
      const url = buildTerms(p).handoff_url;
      if (url) hosts.add(new URL(url).host);
    }
  }
  return [...hosts].sort();
}

// A compose app's service (e.g. api or web); omitted means all of them, or the first for a command.
const SERVICE = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,62}$/)
  .optional()
  .describe("For a compose app: the service (e.g. api or web)");

// The build a deployment runs: a build of the developer's workspace's app (or their own) that Mynt verified and pushed.
async function verifiedBuild(store: Store, user: User, buildId: string) {
  const r = await store.buildRun(buildId);
  if (!r || !(await canSeeBuild(store, user, r))) return { error: `No build of yours with id '${buildId}'` };
  if (r.status !== "succeeded" || !r.repository || !r.commit_sha) return { error: `Build '${buildId}' didn't pass Mynt's verification (status ${r.status}), so it can't be hosted` };
  return { build: { id: r.id, app_id: r.app_id, repository: r.repository, commit_sha: r.commit_sha } };
}

// What runs for a hosted app, as hosting_status and Mynt Studio show it: the release's images by digest, or that the
// machine built the commit itself. A figure the machine hasn't reported is null, never a guess.
export function onlineView(commitSha: string, release: OnlineRelease | undefined) {
  if (!release) return { from: "built_on_machine" as const, commit_sha: commitSha, images: [] };
  const loaded = new Map((release.loaded ?? []).map((l) => [l.archive_sha256, l.image_id]));
  return {
    from: "image_store" as const,
    build_id: release.build_id,
    release_key_id: release.key_id,
    manifest_sha256: release.manifest_sha256,
    // When the machine checked Mynt's signature on the manifest; null while the deploy runs.
    signature_verified_on_machine_at: release.verified_on_machine_at,
    images: release.images.map((i) => ({
      service: i.service,
      image_digest: i.image_digest,
      archive_sha256: i.archive_sha256,
      archive_bytes: i.archive_bytes,
      // The image id the machine's container engine reported after it loaded the archive it had just verified.
      loaded_image_id: loaded.get(i.archive_sha256) ?? null,
      // Engines that keep images differently number them differently, so only a matching id says "same"; the
      // archive's sha256, which the machine checked against the signed manifest, is what proves the bytes.
      matches_verified_digest: loaded.has(i.archive_sha256) ? loaded.get(i.archive_sha256) === i.image_digest : null,
    })),
  };
}

// A developer's view of their hosting: the VM and tunnel fields only mean something in the legacy gateway
// (WireGuard) mode; under direct hosting each app has its own VM, so they're left out.
export function developerTenant(tenant: Tenant, direct: boolean): Partial<Tenant> {
  if (!direct) return tenant;
  const { vm_id: _vm, tunnel_ip: _ip, wg_public_key: _wg, ...rest } = tenant;
  return rest;
}

// Hosting belongs to a workspace: its apps run on its tenant whoever deploys them, and only its owners and admins
// turn it on or log in to its VMs. A developer tenant from before workspaces keeps what it hosts until it's deployed
// again; logging in to it needs owner or admin standing in every workspace whose apps it still runs.
export function registerHostingTools(server: McpServer, store: Store, user: User, hosting: HostingService, builds: BuildService | null = null, vendors: VendorCallOptions = {}) {
  const WORKSPACE = z.string().optional().describe("The workspace (list_workspaces). Default: your own");
  // The named workspace if the caller is in it, else their own; `manage`: owners and admins only.
  const workspaceOf = async (id: string | undefined, manage: boolean): Promise<{ id: string } | { error: string }> => {
    const ws = id ?? (await createdWorkspaces(store.db, user.id))[0] ?? (manage ? await personalWorkspace(store.db, user.id) : null);
    if (!ws) return { error: "You have no workspace of your own yet; name one with workspace_id" };
    const role = await workspaceRole(store.db, ws, user.id);
    if (!role) return { error: `No workspace of yours with id '${ws}'` };
    if (manage && role === "member") return { error: "Only the workspace's owners and admins manage its hosting" };
    return { id: ws };
  };

  // An app in Production serves real customers on a live key. What is online there, and what runs inside it, is its
  // workspace's owners' and admins' to change, as promoting it was: being a member of the workspace is not enough.
  // Idea and Staging stay every member's, so building and testing aren't slowed. Reading status and logs stays every
  // member's in every stage. A refused attempt is in the audit trail (deploy_app_refused, undeploy_app_refused,
  // app_restart_refused, app_exec_refused; never the command). There is no automatic deploy of an app: nothing but
  // deploy_app puts an app's build online, so nothing goes round this.
  const productionOperatorRefusal = async (app: App, what: string, production: boolean): Promise<string | null> => {
    if (!production) return null;
    const role = await appRole(store, user, app);
    if (role === "owner" || role === "admin") return null;
    return app.kind === "service"
      ? `This service is in Production: only its workspace's owners and admins ${what}. Ask one of them.`
      : `This app is in Production: only its workspace's owners and admins ${what}. Ask one of them. In Idea and Staging any member of the workspace can.`;
  };
  const notOperator = (app: App) => ({ reason: "production_needs_owner_or_admin", stage: "production", workspace_id: app.workspace_id });

  server.registerTool(
    "request_hosting",
    {
      title: "Get your isolated hosting",
      description:
        "Developer (a workspace's owners and admins): turn on hosting for a workspace's apps. Each app deployed gets its own VM, and each Compose service with a mynt.port label gets a public HTTPS address on the hosting provider's domain (e.g. https://mynt-<first 8 characters of the app id>.style.dev). The app's Mynt key is never stored on its VM: Mynt adds it at the edge to the app's calls to Mynt. Apps run there only from commits Mynt verified.",
      inputSchema: { workspace_id: WORKSPACE },
    },
    async ({ workspace_id }) => {
      if (!hosting.enabled) return fail("Hosting isn't configured on this deployment yet");
      const ws = await workspaceOf(workspace_id, true);
      if ("error" in ws) return fail(ws.error);
      const tenant = await hosting.provisionWorkspace(ws.id);
      await store.audit(user.id, "request_hosting", tenant.id, { status: tenant.status, workspace_id: ws.id });
      return json(developerTenant(tenant, isDirect(hosting.provider)));
    },
  );

  server.registerTool(
    "hosting_status",
    {
      title: "Your hosting",
      description:
        "Developer: a workspace's hosting: its status, the apps it hosts (from which verified build, on which port) and the public address of each app and service. For each app, `online` says what runs: from Mynt's image store, each image's digest and the sha256 of its archive, as the machine verified and loaded them (with when it checked Mynt's signature); or built on the machine from the verified commit, on a Mynt that keeps no images or for an app deployed before it did. `rollback_to` is the build rollback_deploy would put back, when there is one.",
      inputSchema: { workspace_id: WORKSPACE },
      annotations: { readOnlyHint: true },
    },
    async ({ workspace_id }) => {
      const ws = await workspaceOf(workspace_id, false);
      if ("error" in ws) return fail(ws.error);
      const tenant = await hosting.tenantOfWorkspace(ws.id);
      // The workspace's apps still on a developer's hosting from before workspaces, until they're deployed again.
      const legacy = (
        await store.db.query(
          `SELECT h.app_id::text AS app_id, h.status, h.commit_sha, h.updated_at FROM financial_products.hosted_apps h
           JOIN financial_products.apps a ON a.id = h.app_id JOIN financial_products.hosting_tenants t ON t.id = h.tenant_id
           WHERE a.workspace_id::text = $1 AND t.workspace_id IS NULL`,
          [ws.id],
        )
      ).rows.map((r) => ({ ...(r as Record<string, unknown>), legacy: true }));
      if (!tenant) return json({ tenant: null, apps: legacy });
      const routes = await hosting.routes();
      const hostedNow = await hosting.hostedApps(tenant.id);
      const previous = new Map(await Promise.all(hostedNow.map(async (h) => [h.app_id, await hosting.previousOnline(h.app_id)] as const)));
      const apps = hostedNow.map(({ release, ...h }) => {
        const route = routes.find((r) => r.upstream === `${tenant.tunnel_ip}:${h.port}`);
        const direct = hosting.provider && "direct" in hosting.provider ? hosting.appDomain(h.app_id, "web", h.address_tag ?? null) : null;
        const services = h.services?.map((x) => ({ ...x, url: x.domain ? `https://${x.domain}` : null }));
        return { ...h, ...(services ? { services } : {}), url: route ? `https://${route.host}` : direct ? `https://${direct}` : null, online: onlineView(h.commit_sha, release), rollback_to: previous.get(h.app_id)?.build_id ?? null };
      });
      return json({ tenant: developerTenant(tenant, isDirect(hosting.provider)), apps: [...apps, ...legacy], usage: await hosting.usage(tenant) });
    },
  );

  // Puts a verified build online: deploy_app with a build the developer names, rollback_deploy with the build that was
  // online before. One path, so who may and what the build must pass are the same for both.
  const putOnline = async (app_id: string, build_id: string, rollback: { from_build_id: string | null } | null) => {
      if (!hosting.enabled) return fail("Hosting isn't configured on this deployment yet");
      const app = await memberApp(store, user, app_id);
      if (!app) return fail(`No app of yours with id '${app_id}'`);
      if (app.kind === "service") {
        // A service's build receives its signing secret and subscribers' requests: its firm's owners and admins only.
        const refused = (await serviceOperatorRefusal(store, user, app)) ?? serviceHostingRefusal(hosting);
        if (refused) return fail(refused);
      }
      // Read once: the stage that decides who may deploy and which checks the build must pass also decides the key, so
      // a build that skipped the production checks (the app was promoted meanwhile) never gets a live one.
      const production = await isProduction(store.db, app.id);
      const notTheirs = await productionOperatorRefusal(app, "put a build online", production);
      if (notTheirs) {
        await store.audit(user.id, "deploy_app_refused", app_id, { ...notOperator(app), build_id });
        return fail(notTheirs);
      }
      // The app's workspace's hosting, whoever deploys it.
      const tenant = app.workspace_id ? await hosting.tenantOfWorkspace(app.workspace_id) : await hosting.tenantOf(user.id);
      if (!tenant) return fail("The workspace has no hosting yet: an owner or admin turns it on (request_hosting)");
      if (tenant.status !== "running") return fail(`The workspace's hosting is ${tenant.status}`);
      const found = await verifiedBuild(store, user, build_id);
      if ("error" in found) return fail(found.error!);
      if (found.build.app_id && found.build.app_id !== app_id) return fail(`Build '${build_id}' was for another app`);
      // In Production a build goes online only if the production checks that are about the build pass for it
      // (promotions.ts, productionDeployBlockers). A service has its own rule: its new build goes online beside the
      // serving one and takes over only when those checks pass (services.ts).
      if (production && app.kind !== "service") {
        const blockers = await productionDeployBlockers(store, app, build_id);
        if (blockers.length) {
          await store.audit(user.id, "deploy_app_refused", app_id, { reason: "production_checks", stage: "production", build_id, failing: blockers.map((c) => c.id), workspace_id: app.workspace_id });
          return fail(
            `Build ${build_id.slice(0, 8)} can't go online: this app is in Production, where a build goes online only if it passes the production checks about the build. ${blockers
              .map((c) => `${c.label}: ${c.detail}${c.fix?.tool ? ` (${c.fix.tool})` : ""}`)
              .join("; ")}. The build that is online stays as it is`,
          );
        }
      }
      // On a Mynt that keeps images, a build goes online by its release: the images Mynt built once, signed and
      // stored, checked now against Mynt's release key. Nothing is fetched from the repository and nothing is built.
      let release: DeployRelease | null;
      try {
        release = await hosting.releaseFor(build_id);
      } catch (e) {
        await store.audit(user.id, "deploy_app_refused", app_id, { reason: "release", build_id, workspace_id: app.workspace_id, ...(production ? { stage: "production" } : {}) });
        return fail(`${(e as Error).message}. The build that is online stays as it is`);
      }
      if (rollback && !release) return fail("This Mynt keeps no images, so there is no stored release to put back. deploy_app with the earlier build builds it again on the app's machine");
      if (!release) {
        // A teammate's build of this app in its managed repository: the deployer gets the same access its builders have.
        if (builds) await builds.ensureManagedConnection(user.id, app_id, found.build.repository).catch(() => undefined);
        // The machine fetches the source through the developer's connection to the repository: only once an admin approved it.
        try {
          requireApproved(await connectionApproval(store.db, user.id, found.build.repository), found.build.repository);
        } catch (e) {
          return fail((e as Error).message);
        }
      }
      // A live key only for a published app in Production (production gates real money); else sandbox.
      const environment = app.status === "published" && production ? "live" : "sandbox";
      let plan;
      try {
        plan = release ? hosting.planRelease(release) : await hosting.planSource(user.id, found.build.repository, found.build.commit_sha);
      } catch (e) {
        return fail((e as Error).message);
      }
      if (plan.check?.errors.length) return fail(`Mynt can't host this compose file: ${plan.check.errors.join("; ")}`);
      if (plan.composeFile && !(hosting.provider && "direct" in hosting.provider)) return fail("Compose apps need direct hosting (Freestyle), which isn't configured here");
      const egress = await egressFor(store, hosting, app_id, !!release);
      const { key: runtimeKey, secret } = await store.createApiKey(user.id, { app_id, environment, label: "hosted runtime", allowed_origins: [] });
      // Sealed for the edge and never shown: the workspace's, not the deployer's (their leaving doesn't stop the app).
      await store.db.query("UPDATE financial_products.api_keys SET created_by = NULL, last_secret_issued_to = NULL WHERE id = $1", [runtimeKey.id]);
      const what = { build_id, commit_sha: found.build.commit_sha, environment, ...(rollback ? { from_build_id: rollback.from_build_id } : {}), ...(release ? { release: release.release.images.map((i) => ({ service: i.service, archive_sha256: i.archive.sha256 })) } : {}) };
      // What the caller sees of the release: each image's digests, never a link to the store.
      const from = release ? { from: "Mynt's image store: the machine checks Mynt's signature and each image's sha256 before it starts anything", images: release.release.images.map((i) => ({ service: i.service, image_digest: i.image_id, archive_sha256: i.archive.sha256 })) } : { from: "built on the app's machine from the verified commit (this Mynt keeps no images)" };
      // A service with a build serving subscribers: this build goes online beside it, on a copy of its own with a
      // signing secret of its own, and takes over only once Mynt's test of it passes. The serving build, its offering
      // and its listing are untouched until then (and for good, if it fails).
      const serving = app.kind === "service" && isDirect(hosting.provider) ? await servingOffering(store, app_id) : null;
      if (serving) {
        const own = candidateSettings();
        const copy = await hosting.deployCandidate(tenant, app, found.build, secret, environment === "sandbox", egress, plan, user.id, own.settings, release);
        await store.audit(user.id, rollback ? "rollback_deploy" : "deploy_app", app_id, { ...what, beside: serving.app_build_id });
        const service = await serviceBuildBeside(store, app, serving, copy.id, build_id, own.sealed, user.id);
        const deployed = hosting.pending;
        hosting.pending = deployed.then(() => testCandidate(store, hosting, app, copy.id, vendors)).catch((e) => console.error(`Testing the new build of ${app_id}: ${(e as Error).name}`));
        const { id: _id, address_tag: _tag, error: _error, ...shown } = copy;
        return json({ ...shown, beside_serving_build: serving.app_build_id, environment, egress, url: null, release: from, service });
      }
      // A service is handed its vendor signing secret as a hosted setting (direct hosting only).
      const settings = isDirect(hosting.provider) ? await serviceSettings(store, app_id) : {};
      const hosted = await hosting.deploy(tenant, app, found.build, secret, environment === "sandbox", egress, plan, user.id, settings, release);
      await store.audit(user.id, rollback ? "rollback_deploy" : "deploy_app", app_id, what);
      // A service's offering follows the deploy: pointed at the hosted address, and off (needs conformance) until Mynt
      // has tested this build, which it does itself as soon as the build answers.
      const service = await serviceDeployed(store, hosting, app, build_id, user.id, vendors);
      if (service && isDirect(hosting.provider)) {
        const deployed = hosting.pending;
        hosting.pending = deployed.then(() => conformanceAfterDeploy(store, app, build_id, vendors)).catch((e) => console.error(`Conformance after deploying ${app_id}: ${(e as Error).name}`));
      }
      const domain = hosting.appDomain(app_id, "web", hosted.address_tag ?? null);
      const { release: _online, ...row } = hosted;
      return json({
        ...row,
        environment,
        egress,
        url: domain ? `https://${domain}` : null,
        ...(hosted.services ? { services: hosted.services.map((x) => ({ ...x, url: x.domain ? `https://${x.domain}` : null })) } : {}),
        release: from,
        ...(rollback ? { rolled_back_from: rollback.from_build_id } : {}),
        ...(service ? { service } : {}),
      });
  };

  server.registerTool(
    "deploy_app",
    {
      title: "Host an app",
      description:
        "Developer: run one of your apps on its own VM from a build Mynt verified (build_id from your coding-agent builds). The machine builds nothing: it runs the container images Mynt built once while verifying that build, signed and stored (get_build_release). Mynt hands it the signed release manifest, its public key and a link to each image archive that works for minutes; the machine checks the signature and each archive's sha256 against the manifest before it starts anything, and refuses on a mismatch, leaving what was online as it was. A build verified before Mynt kept images can't go online this way: start a new build with continue_from it. (On a Mynt with no image store, the machine fetches exactly that commit and builds it instead, and hosting_status says so.) Each Compose service listens on the port its mynt.port label names and is served publicly over HTTPS. Mynt gives the app a dedicated key (live once the app is in Production and published, else sandbox), added at the edge to its calls to Mynt and never stored on the VM. Deploying again with a newer build replaces it. Any member of the app's workspace deploys it in Idea and Staging. In Production only the workspace's owners and admins do, and a build goes online only if it passes the production checks that are about the build, read for that build: it is a build of this app that Mynt verified, its independent audit passed, it has no open critical or high audit findings, its own production code review is complete with no critical or high finding (ask first with request_production_review; an older build's review doesn't count) and, when the app moves value, a Mynt admin signed off that very build (ask first with request_promotion_signoff). Otherwise it is refused with the failing checks, in get_promotion_checks' words, and the build online stays as it is. A service (create_service) differs: only an owner or admin of its workspace, at the firm that offers it, puts a build online; it needs direct hosting; and while a build of it serves subscribers, a newer build goes online beside it, with a signing secret of its own, and takes over only after Mynt's conformance test passes on it (and, in Production, the other production checks). If it fails it is removed and the serving build, its offering and its listing are unchanged.",
      inputSchema: { app_id: z.string(), build_id: z.string() },
    },
    async ({ app_id, build_id }) => putOnline(app_id, build_id, null),
  );

  server.registerTool(
    "rollback_deploy",
    {
      title: "Put the previous build back online",
      description:
        "Developer: put back online the build that was online for this app before the one that is now. Nothing is built again: the machine runs the same image archives Mynt verified, signed and stored for that build, and checks Mynt's signature and each archive's sha256 before it starts anything. Mynt keeps the previous build's images for as long as the app is online, so there is always one build to go back to. Who may do it, and what the build must pass, are deploy_app's rules (in Production: the workspace's owners and admins, and the production checks about that build; a service's earlier build goes online beside the serving one and takes over only after Mynt's conformance test passes on it). Refused, with why, when no other build has been online, when that build's images are no longer stored or no longer verify, or on a Mynt that keeps no images. Rolling back again returns to the build you rolled back from. This is about what runs; rollback_app is a different tool, which restores an earlier release of the app's definition.",
      inputSchema: { app_id: z.string() },
    },
    async ({ app_id }) => {
      if (!hosting.enabled) return fail("Hosting isn't configured on this deployment yet");
      const app = await memberApp(store, user, app_id);
      if (!app) return fail(`No app of yours with id '${app_id}'`);
      const now = (await hosting.hostedApps()).find((h) => h.app_id === app_id);
      if (!now) return fail(`'${app_id}' isn't hosted, so there is nothing to roll back`);
      const previous = await hosting.previousOnline(app_id);
      if (!previous) return fail("No other build has been online for this app, so there is nothing to roll back to");
      return putOnline(app_id, previous.build_id, { from_build_id: now.build_id });
    },
  );


  server.registerTool(
    "undeploy_app",
    {
      title: "Stop hosting an app",
      description:
        "Developer: stop hosting one of your apps; its public addresses go away and, under direct hosting, its VM is deleted. Any member of the app's workspace in Idea and Staging; in Production only the workspace's owners and admins. A service: only an owner or admin of its workspace, at the firm that offers it; its offering is suspended (subscribers' calls stop, and products that hand off through it drift) until it is online again and passes.",
      inputSchema: { app_id: z.string() },
      annotations: { destructiveHint: true },
    },
    async ({ app_id }) => {
      const app = await memberApp(store, user, app_id);
      if (!app) return fail(`No app of yours with id '${app_id}'`);
      // Taking a service offline stops every subscriber's calls: its firm's owners and admins only.
      const refused = await serviceOperatorRefusal(store, user, app);
      if (refused) return fail(refused);
      const notTheirs = await productionOperatorRefusal(app, "take it offline", await isProduction(store.db, app.id));
      if (notTheirs) {
        await store.audit(user.id, "undeploy_app_refused", app_id, notOperator(app));
        return fail(notTheirs);
      }
      if (!(await hosting.undeploy(app_id))) return fail(`'${app_id}' isn't hosted`);
      await store.audit(user.id, "undeploy_app", app_id);
      // A service's offering is suspended, with the reason, until it is online again.
      const suspended = await serviceOffline(store, app, user.id);
      return json({ app_id, hosted: false, ...(suspended ? { service_suspended: suspended } : {}) });
    },
  );

  server.registerTool(
    "vm_access",
    {
      title: "Log in to your hosting VM",
      description:
        "Developer (a workspace's owners and admins): SSH logins to the workspace's hosted apps' VMs (each app has its own) as a Linux user (in the docker group, no sudo), valid for a few hours; new logins revoke the last ones, and so does anyone leaving the workspace. Paste a command in a terminal, or use it as a VS Code Remote-SSH host. Keep them private: they're credentials. Apps' Mynt keys aren't on the VMs (they're added to calls to Mynt on the way out).",
      inputSchema: { hours: z.number().int().min(1).max(24).default(8), workspace_id: WORKSPACE, legacy: z.boolean().default(false).describe("Your own hosting from before workspaces, instead") },
    },
    async ({ hours, workspace_id, legacy }) => {
      let tenant;
      if (legacy) {
        // Your own tenant from before workspaces: only while you're an owner or admin of every workspace it serves.
        tenant = await hosting.tenantOf(user.id);
        if (!tenant) return fail("You have no hosting of your own from before workspaces");
        const served = (
          await store.db.query(
            "SELECT DISTINCT a.workspace_id::text AS ws FROM financial_products.hosted_apps h JOIN financial_products.apps a ON a.id = h.app_id WHERE h.tenant_id = $1",
            [tenant.id],
          )
        ).rows as { ws: string | null }[];
        for (const { ws } of served) {
          const role = ws ? await workspaceRole(store.db, ws, user.id) : null;
          if (role !== "owner" && role !== "admin") return fail("That VM runs apps of a workspace you're no longer an owner or admin of; ask its owners to redeploy them");
        }
      } else {
        const ws = await workspaceOf(workspace_id, true);
        if ("error" in ws) return fail(ws.error);
        tenant = await hosting.tenantOfWorkspace(ws.id);
        if (!tenant) return fail("The workspace has no hosting yet (request_hosting)");
      }
      try {
        const access = await hosting.vmAccess(tenant, hours, user.id);
        await store.audit(user.id, "vm_access", tenant.id, { hours });
        return json({ ...access, user: "developer", note: "Your apps run as containers named mynt-app-<id>: docker ps, docker logs, docker exec." });
      } catch (e) {
        return fail((e as Error).message);
      }
    },
  );

  // The VM the app runs on: the developer asks, the VM's agent does it within a few seconds over the tunnel.
  // Nothing reaches the VM from outside; commands only ever touch the developer's own app containers.
  // A workspace's app runs on the VM of whoever deployed it: commands go there, for any member of the workspace.
  const onVm = async (app_id: string, kind: HostingCommandKind, args: Record<string, unknown>, waitSeconds: number) => {
    const app = await memberApp(store, user, app_id);
    if (!app) return fail(`No app of yours with id '${app_id}'`);
    // A command inside a service's container can read its settings (the signing secret), and a restart interrupts its
    // subscribers: the same people who put it online. Reading its status and logs stays every member's.
    const refused = kind === "exec" || kind === "restart" ? await serviceOperatorRefusal(store, user, app) : null;
    if (refused) return fail(refused.replace("put a service online or take it offline", "run commands in a service or restart it").replace("put it online or take it offline", "run commands in it or restart it"));
    // In Production a command can read what the app holds for real customers, and a restart interrupts them: owners and
    // admins only. Status and logs stay every member's.
    const notTheirs = kind === "exec" || kind === "restart" ? await productionOperatorRefusal(app, kind === "exec" ? "run commands in it" : "restart it", await isProduction(store.db, app.id)) : null;
    if (notTheirs) {
      await store.audit(user.id, kind === "exec" ? "app_exec_refused" : "app_restart_refused", app_id, notOperator(app));
      return fail(notTheirs);
    }
    const tenant = (await hosting.tenantHostingApp(app_id)) ?? (app.workspace_id ? await hosting.tenantOfWorkspace(app.workspace_id) : await hosting.tenantOf(user.id));
    if (!tenant) return fail("You have no hosting yet (request_hosting)");
    try {
      const queued = await hosting.queueCommand(tenant, app_id, kind, args, user.id);
      await store.audit(user.id, `app_${kind}`, app_id, kind === "exec" ? { command: args.command } : args);
      const c = await hosting.waitForCommand(queued.id, waitSeconds * 1000);
      if (c.status === "done") return json({ app_id, kind, exit_code: c.exit_code, output: c.output });
      return fail(c.status === "expired" ? "Your VM didn't pick this up; it may be offline (hosting_status)" : `Your VM hasn't answered within ${waitSeconds}s; try again shortly`);
    } catch (e) {
      return fail((e as Error).message);
    }
  };

  server.registerTool(
    "app_status",
    {
      title: "How a hosted app is doing",
      description: "Developer: your hosted app on your VM, each Compose service (or its one container): running or not, since when, health, how many times it restarted, image (the verified commit), CPU and memory.",
      inputSchema: { app_id: z.string() },
      annotations: { readOnlyHint: true },
    },
    async ({ app_id }) => onVm(app_id, "status", {}, 30),
  );

  server.registerTool(
    "app_logs",
    {
      title: "A hosted app's logs",
      description: "Developer: the latest log lines of your hosted app, with timestamps. Secrets are scrubbed.",
      inputSchema: { app_id: z.string(), tail: z.number().int().min(1).max(2000).default(200), service: SERVICE },
      annotations: { readOnlyHint: true },
    },
    async ({ app_id, tail, service }) => onVm(app_id, "logs", { tail, ...(service ? { service } : {}) }, 30),
  );

  server.registerTool(
    "app_run",
    {
      title: "Run a command in a hosted app",
      description:
        "Developer: run a shell command inside your hosted app's container (under gVisor, read-only apart from /tmp), e.g. 'node --version' or 'wget -qO- localhost:<your mynt.port>/healthz'. It never runs on the VM itself. Output is capped and secrets are scrubbed; every command is audited. For an app in Production: only its workspace's owners and admins.",
      inputSchema: { app_id: z.string(), command: z.string().min(1).max(4000), timeout_seconds: z.number().int().min(1).max(120).default(30), service: SERVICE },
    },
    async ({ app_id, command, timeout_seconds, service }) => onVm(app_id, "exec", { command, timeout_seconds, ...(service ? { service } : {}) }, timeout_seconds + 15),
  );

  server.registerTool(
    "restart_app",
    {
      title: "Restart a hosted app",
      description: "Developer: restart your hosted app's container on your VM (same verified commit). For an app in Production: only its workspace's owners and admins.",
      inputSchema: { app_id: z.string(), service: SERVICE },
    },
    async ({ app_id, service }) => onVm(app_id, "restart", service ? { service } : {}, 60),
  );
}

export function registerHostingAdminTools(server: McpServer, store: Store, user: User, hosting: HostingService) {
  server.registerTool(
    "list_tenants",
    {
      title: "Hosting tenants",
      description: "Admin: every developer's hosting VM, its status and tunnel address, and the apps it runs.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => json(await Promise.all((await hosting.tenants()).map(async (t) => ({ ...t, apps: await hosting.hostedApps(t.id), usage: await hosting.usage(t) })))),
  );

  for (const [name, action, description] of [
    ["suspend_tenant", "suspend", "Admin: the kill switch. Cuts a developer's VM off at once (its tunnel, routes and egress are dropped from the gateway) and powers it off. Resume with resume_tenant."],
    ["resume_tenant", "resume", "Admin: put a suspended developer's VM back on the gateway and power it on."],
  ] as const) {
    server.registerTool(
      name,
      { title: name.replace("_", " "), description, inputSchema: { tenant_id: z.string(), reason: z.string().min(3).optional() }, ...(action === "suspend" ? { annotations: { destructiveHint: true } } : {}) },
      async ({ tenant_id, reason }) => {
        const t = action === "suspend" ? await hosting.suspend(tenant_id) : await hosting.resume(tenant_id);
        if (!t) return fail(`No ${action === "resume" ? "suspended " : ""}tenant '${tenant_id}'`);
        await store.audit(user.id, name, tenant_id, { reason });
        return json(t);
      },
    );
  }
}
