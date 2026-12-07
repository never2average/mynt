#!/usr/bin/env node
import { ClerkOrgDirectory } from "./clerk-orgs.js";
import { orgInstanceId, WorkspaceSync } from "./workspace-sync.js";
import { setOrgDirectory } from "./workspaces.js";
import { finishArchives, releaseLapsedInvites, retryOffboards } from "./workspaces.js";
import { offboardingServices } from "./server.js";
import { parseArgs } from "node:util";
import { AgentMeter } from "./agent-meter.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ClerkAdmin, ClerkAuth, ClerkIdentityProvider, clerkConfigFromEnv, registerFirstPartyApp } from "./auth.js";
import { LinkedAccountsService } from "./linked-accounts.js";
import { sandboxesFromEnv } from "./sandbox-providers/index.js";
import { serialLoop } from "./worker.js";
import { BdService, bdConfigFromEnv } from "./bd.js";
import { HostingService, hostingConfigFromEnv, hostingProviderFromEnv } from "./hosting.js";
import { egressFor } from "./hosting-tools.js";
import { ModuleRegistry } from "./modules.js";
import { driftSweep } from "./pins.js";
import { startFirmChecksWorker } from "./firm-check-tools.js";
import { recomputeDerived } from "./derived.js";
import { DeskService, deskConfigFromEnv } from "./desk.js";
import { ExploreService, exploreConfigFromEnv } from "./explore.js";
import { ReviewService, reviewConfigFromEnv } from "./review.js";
import { BuildService, buildConfigFromEnv } from "./builds.js";
import { AppWorkspaces } from "./app-workspaces.js";
import { connectPostgres } from "./db.js";
import { createMcpHttpServer } from "./http.js";
import { GitHubApp, GitHubRepoHost } from "./github.js";
import { startWebhookWorker } from "./runtime.js";
import { pollRampAdapterTransfers } from "./ramp-adapters/index.js";
import { sweepVendorActionRuns } from "./vendors.js";
import { sweepStaleMovements } from "./money-rails.js";
import { exitedLiquidityProvider, liquidityConfigFromEnv, liquidityProviderBooks, LiquidityWorker, liquidityProvidersOf, openWithdrawalRequests, poolSponsorOf, poolsOf } from "./liquidity.js";
import { createServer } from "./server.js";
import { SolanaService } from "./solana/service.js";
import { EsignSettings } from "./esign-settings.js";
import { installPlatformKeys, PlatformKeyVault } from "./platform-keys.js";
import { OperationalSettings } from "./platform-settings.js";
import { BenchmarkService } from "./benchmarks.js";
import { solanaConfigFromEnv } from "./solana/service.js";
import { turnkeyFromEnv } from "./solana/custody/turnkey.js";
import { CovenantService } from "./covenants.js";
import { sweepAgreementAudits } from "./agreement-audits.js";
import { TreasuryService, treasuryConfigFromEnv } from "./treasury.js";
import { partnerLedgerFor } from "./partner-kit.js";
import { initializeHealthProgram, loadFlowsFor, productHealthConfigFromEnv, ProductHealthService, SolanaHealthChain } from "./product-health.js";
import { Keypair } from "./solana/codec.js";
import { gateConfigFromEnv, MainnetGateService } from "./solana/mainnet-gate.js";
import { ProductionReviewService } from "./production-reviews.js";
import { WorkflowRunService, workflowDeps } from "./workflow-runs.js";
import { installReleaseSigner } from "./release.js";
import { CLUSTERS, type Cluster } from "./solana/rpc.js";
import { readFileSync } from "node:fs";
import { adoptVault, bootVault, ConfidentialReleases, confidentialHostFromEnv, initialiseHost, rewrapVault } from "./confidential/index.js";
import type { Db } from "./db.js";
import { ROLES, Store, type Role } from "./store.js";

const USAGE = `Usage:
  mynt [serve]                         Run over stdio (token from FINANCIAL_PRODUCTS_TOKEN)
  mynt serve-http [--port 3000] [--host 127.0.0.1]
  mynt users invite --email <email> --role <${ROLES.join("|")}> [--role ...]   (bootstrap; admins then use Mynt)
  mynt users revoke --email <email>
  mynt users add --name <name> --role <role> [--role ...]   Local token (stdio, or HTTP without Clerk)
  mynt users list
  mynt clerk setup                     Turn on Clerk's allowlist and MCP client registration
  mynt clerk sync-workspaces [--apply] [--send-invites]
                                       Give each workspace from before organizations its Clerk organization and members
                                       (a dry run without --apply; prints counts only; a rerun resumes). --send-invites
                                       also turns open invites into Clerk invitations, which email the invitees
  mynt clerk first-party --update-scopes <name or client id>     Repair an existing first-party app's scopes (openid profile email);
                                       keeps its secret, prints only its name and client id
  mynt clerk first-party <name> <redirect-uri> [--file <path>]   Register one of Mynt's own apps (no consent screen);
                                       prints its client id, writes id and secret to a file readable only by the
                                       user who runs it (the secret is never printed)
  mynt hosting wg-peers                The gateway's WireGuard peers (running tenants)
  mynt hosting egress-allowlist        Hosts tenant VMs may reach through the gateway
  mynt hosting routes                  Caddy sites for hosted apps (<app>.<HOSTING_APPS_DOMAIN> to the tenant tunnel)
  mynt solana import-key --cluster mainnet --file <keypair.json>   Seal an existing Solana keypair as that cluster's deploy authority
  mynt product-health publisher --program-id <address>      The devnet publisher key's address (created in the vault if new)
  mynt product-health init --program-id <address> --file <upgrade-authority-keypair.json>   Once, after deploying: name the publisher on chain
  mynt confidential status             Which confidential host this server uses, what it attests, and whether it holds the vault's keys
  mynt confidential init               Once, on a new confidential service: makes its root key (wrapped; Mynt stores it for an enclave)
  mynt confidential adopt              Once, after deploying the confidential service: it adopts MYNT_VAULT_KEY (restart after)
  mynt confidential rewrap [--apply]   Then: count (or, with --apply, re-seal) every value sealed with MYNT_VAULT_KEY under the
                                       released data key, after which MYNT_VAULT_KEY can be removed from the server

Environment:
  DATABASE_URL              Postgres connection string, e.g. your Supabase database (required)
  CLERK_SECRET_KEY          With CLERK_PUBLISHABLE_KEY and PUBLIC_URL: HTTP requires Clerk sign-in + whitelist
  CLERK_PUBLISHABLE_KEY
  PUBLIC_URL                Public origin of this server, e.g. https://mcp.example.com
  FINANCIAL_PRODUCTS_FILE   JSON catalog used to seed published products
  FINANCIAL_PRODUCTS_TOKEN  User token for stdio mode; omit to browse as a guest
  BOAT_API_KEY              With PUBLIC_URL and a model backend: coding-agent builds in boat.dev sandboxes (BUILD_CAP_USD, ...)
  SANDBOX_PROVIDER=freestyle  Agent sandboxes on Freestyle VMs instead (with FREESTYLE_API_KEY; FREESTYLE_USD_PER_HOUR for spend caps)
  FREESTYLE_API_KEY         Developers' hosting on Freestyle VMs (direct: per-domain egress, public routes, SSH logins)
  GOOGLE_APPLICATION_CREDENTIALS  Service account key file: build agents use Claude on Vertex AI (VERTEX_PROJECT_ID, VERTEX_REGION=global)
  DESK_JOB_CAP_USD          Innovators' product desk (with BOAT_API_KEY and the GitHub App): per-job and DESK_MONTHLY_CAP_USD per-firm caps
  EXPLORE_CAP_USD           Algorithm explorations (with the desk and a model backend): per-exploration cap shared by its explorers (default 20); EXPLORE_MAX_ITERATIONS, EXPLORE_MAX_MINUTES
  REVIEW_AUTO_OPEN=1        Open a governance review for every licence awaiting review (REVIEW_CASE_CAP_USD, REVIEW_MONTHLY_CAP_USD)
  BD_ENABLED=1              Runs Mynt's connector agent (business development) on the same harness (BD_DAILY_CAP, BD_RUN_CAP_USD, ...)
  ANTHROPIC_API_KEY         Otherwise, build agents use the Anthropic API. Either way the credentials stay on Mynt's server
  GITHUB_APP_ID             With GITHUB_APP_PRIVATE_KEY and GITHUB_APP_SLUG: builds push branches and open PRs
  SOLANA_RPC_URL_DEVNET     Solana programs: devnet RPC (default the public devnet endpoint); keys sealed with MYNT_VAULT_KEY
  SOLANA_RPC_URL_MAINNET    Mainnet RPC (no default). Mainnet also needs an admin's configure_solana_signer, and for
                            the mainnet-vault backend SOLANA_MAINNET_VAULT_SIGNER=enabled
  SOLANA_DEVNET_USDC_MINT   Treasury pools (devnet only): the USDC mint pools must hold (default Circle's devnet USDC);
                            TREASURY_INDEX_POLL_MS (default 30000), TREASURY_INDEX_PER_POLL (default 200). The deposit
                            attester is generated in the vault (MYNT_VAULT_KEY) on first use
  PRODUCT_HEALTH_PROGRAM_ID The deployed product-health program (devnet); unset, the worker doesn't run. PRODUCT_HEALTH_INTERVAL_MINUTES (default 60)
  HOSTING_DO_TOKEN          With HOSTING_GATEWAY_ENDPOINT, HOSTING_GATEWAY_PUBLIC_KEY and PUBLIC_URL: a VM per developer for hosted apps
                            (HOSTING_REGION, HOSTING_SIZE, HOSTING_DO_IMAGE, HOSTING_GATEWAY_IP, HOSTING_APPS_DOMAIN)
  CONFIDENTIAL_HOST         local (default: in-process, keyed by MYNT_VAULT_KEY), aws-nitro or gcp-confidential-space, with
                            CONFIDENTIAL_HOST_URL and CONFIDENTIAL_HOST_CLIENT_CERT / CONFIDENTIAL_HOST_CLIENT_KEY (file paths);
                            aws-nitro also CONFIDENTIAL_HOST_KMS_KEY (the wrap key's ARN)
  ESIGN_PROVIDER=signwell   Overrides for e-signature, which admins set up in Mynt Studio (Platform settings → E-signature):
                            SIGNWELL_API_KEY, SIGNWELL_WEBHOOK_ID, ESIGN_TEST_MODE=off. Keys and signed copies are
                            sealed with MYNT_VAULT_KEY

Keys and budgets set from Mynt:
  A Mynt admin can set this server's own keys (the provider, model, sign-in, GitHub, Solana and custody keys above) in
  the platform key vault, and its budgets and limits as operational settings (Mynt Studio: Platform settings). The
  environment wins wherever it sets the name; DATABASE_URL, MYNT_VAULT_KEY and CONFIDENTIAL_HOST_* stay here.`;

const { positionals, values } = parseArgs({
  allowPositionals: true,
  options: {
    name: { type: "string" },
    email: { type: "string" },
    role: { type: "string", multiple: true },
    port: { type: "string", default: process.env.PORT ?? "3000" },
    host: { type: "string", default: process.env.HOST ?? "127.0.0.1" },
    help: { type: "boolean", short: "h" },
    cluster: { type: "string" },
    "program-id": { type: "string" },
    file: { type: "string" },
    "update-scopes": { type: "string" },
    apply: { type: "boolean" },
    "send-invites": { type: "boolean" },
  },
});

const die = (msg: string): never => {
  console.error(msg);
  process.exit(1);
};

const openDb = () => connectPostgres(process.env.DATABASE_URL ?? die("DATABASE_URL is required (your Supabase Postgres connection string)"));
const openStore = () => Store.open(openDb());
// Commands that open the vault: its keys come from the confidential host once they've moved there.
const bootConfidential = async (db: Db) => {
  const releases = await ConfidentialReleases.open(db);
  const host = confidentialHostFromEnv(process.env, releases, db);
  await bootVault(db, host);
  return host;
};

const openServices = async () => {
  const db = openDb();
  const store = await Store.open(db);
  // The confidential host first: once the vault's keys live there, nothing else can open the vault until it releases them.
  const confidentialReleases = await ConfidentialReleases.open(db);
  const confidential = confidentialHostFromEnv(process.env, confidentialReleases, db);
  await bootVault(db, confidential);
  // The platform key vault (platform-keys.ts): Mynt's own keys an admin set from Mynt, sealed by the confidential
  // host. `env` is the environment with those keys filled in where the server doesn't set them, so everything built
  // below from the environment gets them too (after a restart); the environment itself still wins. The operational
  // settings (platform-settings.ts) are read where they're used.
  const platformKeys = await PlatformKeyVault.open(store, { host: confidential });
  installPlatformKeys(platformKeys);
  const env = platformKeys.bootEnv();
  const operationalSettings = await OperationalSettings.open(store);
  const sandboxes = sandboxesFromEnv(env);
  const buildConfig = buildConfigFromEnv(env);
  const github = GitHubApp.fromEnv(env);
  const builds = await BuildService.open(db, store, sandboxes, github, buildConfig);
  // Each app's managed repository, when Mynt has an organization for them (BUILD_MANAGED_REPO_OWNER).
  builds.managedHost = GitHubRepoHost.fromEnv(github, env);
  builds.identity = identity(store, env); // the push check's GitHub account (repo-ownership.ts)
  // Each app's long-running coding workspace: the builder chat's conversations (app-workspaces.ts). It reaches builds
  // through builds.workspaces (its turns' tokens and spend), and ships through builds.
  await AppWorkspaces.open(db, store, builds);
  // Innovators' product desk: their models run as code in sandboxes; agents only for the thinking.
  const deskConfig = deskConfigFromEnv(buildConfig, env);
  const desk = await DeskService.open(db, store, sandboxes, github, deskConfig);
  desk.managedHost = builds.managedHost; // never a firm's workspace (so never an exploration's either)
  // The connector agent shares the builds' sandbox host and model backend. Channels plug in later.
  const bdConfig = bdConfigFromEnv(buildConfig, env);
  const bd = await BdService.open(db, sandboxes, bdConfig);
  // The governance desk: review agents steered by workspaces/governance-review; admins decide.
  const reviewConfig = reviewConfigFromEnv(buildConfig, env);
  const review = await ReviewService.open(db, store, sandboxes, reviewConfig, desk);
  // The desk's algorithm explorations: explorer agents steered by workspaces/algorithm-explorer; Mynt scores.
  const explore = await ExploreService.open(db, store, sandboxes, github, exploreConfigFromEnv(deskConfig, env), desk, review);
  // Developers' hosting: a VM each, fetching their verified commits with a read-only GitHub token.
  const hosting = await HostingService.open(db, hostingProviderFromEnv(env), hostingConfigFromEnv(env), async (developerId, repository) => {
    if (!github) return null;
    // Only through a connection an admin approved (repo-approvals.ts), or one of Mynt's managed repositories.
    const installation = await builds.sourceInstallation(developerId, repository);
    return installation ? github.readTokenFor(repository, installation).catch(() => null) : null;
  });
  const modules = await ModuleRegistry.open(db);
  // Developers' Solana programs; builds hand it the programs Mynt built while verifying.
  const solana = await SolanaService.open(db, store, solanaConfigFromEnv(env), { custody: turnkeyFromEnv(env) });
  builds.solana = solana;
  // The mainnet program gate: every mainnet deploy and upgrade needs its approved review (solana.gate).
  const gate = await MainnetGateService.open(db, store, solana, sandboxes, gateConfigFromEnv(buildConfig, env));
  // Every agent's model calls are metered at the proxy, against its run's cap.
  const meter = await AgentMeter.open(db);
  for (const s of [builds, bd, desk, review, explore, gate]) s.meter = meter;
  // Build once, deploy by digest: both sign and check releases with the key the confidential host holds, and both
  // read the image store's settings each time they use it (image-store.ts).
  builds.confidential = confidential;
  hosting.confidential = confidential;
  installReleaseSigner(confidential);
  // The production code review: the full agent code review a build needs before it goes to Production. It runs on the
  // builds' sandboxes, repository host and meter.
  const productionReviews = await ProductionReviewService.open(db, store, builds);
  // Workflow runs: the builder chat's workflow commands. They start builds and staging code reviews through those same
  // services, read the promotion checks and the app's hosting, and judge each round from Mynt's own records.
  const workflows = await WorkflowRunService.open(db, store, workflowDeps({ db, store, builds, reviews: productionReviews, hosting }));
  // Agent benchmarks: the same services again, over their own tables, run only when an admin starts a run.
  const benchmarks = await BenchmarkService.open(db, store, { sandboxes, repos: github, buildConfig, deskConfig, reviewConfig, bdConfig, gateConfig: gate.config });
  benchmarks.meter = meter;
  // Each product's financial health: encrypted to its licence provider and liquidity providers, fingerprinted on chain.
  const healthConfig = productHealthConfigFromEnv();
  const productHealth = await ProductHealthService.open(db, store, healthConfig, {
    chain: healthConfig.programId ? new SolanaHealthChain(solana, healthConfig.programId) : null,
    flowsFor: await loadFlowsFor(store),
    liquidityProvidersOf: (productId) => liquidityProvidersOf(store, productId),
    exitedLiquidityProvider: (productId, entityId) => exitedLiquidityProvider(store, productId, entityId),
    liquidityProviderBooks: (productId, entityId) => liquidityProviderBooks(store, productId, entityId),
    poolsOf: (productId) => poolsOf(store, productId),
    poolSponsorOf: (poolId) => poolSponsorOf(store, poolId),
    openWithdrawalRequests: (productId, poolId) => openWithdrawalRequests(store, productId, poolId),
    // Each sponsor's ledger: the sandbox until it passes the partner kit's conformance and switches (partner-kit.ts).
    ledgerFor: partnerLedgerFor(store, { signingKeyOf: (entityId) => productHealth.signingKey(entityId) }),
    // Partners' sealed statements are opened and computed there, never here.
    confidential,
  });
  // Pays liquidity pools' withdrawal queues, as far as each pool's latest verified health allows.
  const liquidity = new LiquidityWorker(store, productHealth, liquidityConfigFromEnv(process.env, healthConfig.intervalMs));
  // Licence providers' rules on those records: evaluated on each snapshot and on their own timer.
  const covenants = await CovenantService.open(db, store, productHealth);
  // Pools' on-chain treasuries (devnet): the registry, Mynt's deposit attester and the indexer.
  const treasury = await TreasuryService.open(db, store, solana, treasuryConfigFromEnv(), { sandboxes });
  // E-signature for program agreements: set up by an admin in Mynt Studio (Settings → E-signature), with the
  // environment's ESIGN_PROVIDER, SIGNWELL_API_KEY, SIGNWELL_WEBHOOK_ID and ESIGN_TEST_MODE as overrides. Off until
  // then, and the manual flow stays.
  const esign = await EsignSettings.open(store, { keys: platformKeys });
  return { benchmarks, store, builds, bd, desk, review, explore, hosting, modules, solana, gate, productionReviews, workflows, productHealth, liquidity, covenants, treasury, esign, confidential, confidentialReleases, platformKeys, operationalSettings, env };
};

const parseRoles = (): Role[] => {
  const roles = values.role ?? [];
  if (roles.length === 0) die(USAGE);
  const invalid = roles.filter((r) => !(ROLES as readonly string[]).includes(r));
  if (invalid.length) die(`Unknown role(s): ${invalid.join(", ")}. Use ${ROLES.join(", ")}`);
  return [...new Set(roles)] as Role[];
};

const parseEmail = (): string => {
  const email = values.email?.trim().toLowerCase();
  if (!email || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) die("--email <address> is required");
  return email!;
};

// `env`: the environment, with the platform key vault's keys filled in once the services are open (openServices).
const clerkAdmin = (env: NodeJS.ProcessEnv = process.env) => (env.CLERK_SECRET_KEY ? new ClerkAdmin(env.CLERK_SECRET_KEY) : null);
// Workspaces follow Clerk's organizations when Clerk is the sign-in provider (workspace-sync.ts).
const orgDirectory = async (store: Store, env: NodeJS.ProcessEnv = process.env) =>
  env.CLERK_SECRET_KEY && env.CLERK_PUBLISHABLE_KEY
    ? new ClerkOrgDirectory({
        secretKey: env.CLERK_SECRET_KEY,
        publishableKey: env.CLERK_PUBLISHABLE_KEY,
        accountPortalUrl: env.CLERK_ACCOUNT_PORTAL_URL || undefined,
        instanceId: await orgInstanceId(store.db),
      })
    : null;

// People's linked accounts (GitHub, wallets), read from Clerk when it's the sign-in provider.
const identity = (store: { db: ConstructorParameters<typeof ClerkIdentityProvider>[1] }, env: NodeJS.ProcessEnv = process.env) => {
  const c = env.CLERK_SECRET_KEY && env.CLERK_PUBLISHABLE_KEY ? env : null;
  return c
    ? new LinkedAccountsService(
        new ClerkIdentityProvider(
          { secretKey: c.CLERK_SECRET_KEY!, publishableKey: c.CLERK_PUBLISHABLE_KEY!, accountPortalUrl: c.CLERK_ACCOUNT_PORTAL_URL || undefined },
          store.db,
        ),
      )
    : null;
};

const [command = "serve", sub] = positionals;
if (values.help) {
  console.log(USAGE);
} else if (command === "serve") {
  const { benchmarks, store, builds, bd, desk, review, explore, hosting, modules, solana, gate, productionReviews, workflows, productHealth, covenants, treasury, esign, confidential, confidentialReleases, platformKeys, operationalSettings, env } = await openServices();
  const token = process.env.FINANCIAL_PRODUCTS_TOKEN;
  const user = token ? ((await store.userByToken(token)) ?? die("FINANCIAL_PRODUCTS_TOKEN is not a valid token")) : null;
  await createServer(store, user, { clerkAdmin: clerkAdmin(env), identity: identity(store, env), benchmarks, builds, bd, desk, review, explore, hosting, modules, solana, gate, productionReviews, workflows, productHealth, covenants, treasury, esign, confidential, confidentialReleases, platformKeys, operationalSettings }).connect(new StdioServerTransport());
} else if (command === "serve-http") {
  const port = Number(values.port);
  const { benchmarks, store, builds, bd, desk, review, explore, hosting, modules, solana, gate, productionReviews, workflows, productHealth, liquidity, covenants, treasury, esign, confidential, confidentialReleases, platformKeys, operationalSettings, env } = await openServices();
  // Sign-in first, before anything starts: a server meant to require it (CLERK_PUBLISHABLE_KEY set) whose secret key
  // can't be read (not in the environment, none the key vault could open) stops here, never serving /mcp without it.
  let config: ReturnType<typeof clerkConfigFromEnv>;
  try {
    config = clerkConfigFromEnv(env);
  } catch (e) {
    config = die((e as Error).message);
  }
  // This process runs deploys, so it alone recovers ones a previous run of it left behind.
  solana.recovery = true;
  builds.startWorker();
  if (builds.workspaces instanceof AppWorkspaces) builds.workspaces.startWorker();
  hosting.startUsageWorker(); // what each hosted app's VM costs per period (usage-meter.ts)
  bd.startWorker();
  desk.startWorker();
  explore.startWorker();
  review.startWorker();
  gate.startWorker();
  productionReviews.startWorker();
  workflows.startWorker(); // workflow runs: the builder chat's workflow commands (workflow-runs.ts)
  benchmarks.startWorker();
  productHealth.startWorker();
  liquidity.startWorker();
  covenants.startWorker(); // on its own timer: a rule about missing snapshots has to fire when the health worker never ran
  const clerk = config ? new ClerkAuth(config, store) : null;
  // Workspaces are Clerk organizations: Mynt's tools write there, its webhook and a reconcile worker read back.
  const directory = await orgDirectory(store, env);
  setOrgDirectory(directory);
  const workspaceSync = directory ? new WorkspaceSync(store, directory, offboardingServices({ builds, hosting })) : null;
  if (workspaceSync) {
    let wait = 15 * 60_000;
    const tick = () =>
      workspaceSync
        .reconcileAll()
        .then(() => (wait = 15 * 60_000))
        .catch((e) => {
          wait = Math.min(wait * 2, 2 * 60 * 60_000); // back off while the provider is unhappy
          console.error(`workspace reconcile: ${(e as Error).message}; next in ${Math.round(wait / 60_000)} min`);
        })
        .finally(() => setTimeout(tick, wait));
    setTimeout(tick, 60_000);
  }
  const http = createMcpHttpServer(store, clerk, { clerkAdmin: clerkAdmin(env), identity: identity(store, env), workspaceSync, benchmarks, builds, bd, desk, review, explore, hosting, modules, solana, gate, productionReviews, workflows, productHealth, covenants, treasury, esign, confidential, confidentialReleases, platformKeys, operationalSettings }).listen(port, values.host, () =>
    console.error(`mynt MCP listening on http://${values.host}:${port}/mcp${clerk ? " (Clerk whitelist auth)" : ""}`),
  );
  // Workspace offboardings with a step still to do (a provider was down), and Mynt invites made by workspace invites
  // that lapsed unanswered: every five minutes.
  const workspaceSweep = setInterval(() => {
    retryOffboards(store, offboardingServices({ builds, hosting })).catch((e) => console.error("offboarding retry:", e));
    releaseLapsedInvites(store, clerkAdmin(env)).catch((e) => console.error("lapsed invites:", e));
    finishArchives(store, offboardingServices({ builds, hosting })).catch((e) => console.error("archived workspaces:", e));
  }, 5 * 60 * 1000);
  void workspaceSweep;
  // Sends queued webhook deliveries (events from any process sharing the database).
  const webhooks = startWebhookWorker(store);
  // Licences lapse with time: re-check pinned products hourly (changes made through Mynt re-check at once).
  const drift = setInterval(() => driftSweep(store).catch((e) => console.error("drift sweep:", e)), 60 * 60 * 1000);
  drift.unref();
  // Licence providers' firms: GLEIF and FinCEN re-checked monthly (see firm-checks.ts); a lapse drifts what they sponsor.
  const firmChecks = startFirmChecksWorker(store);
  // Products without a stored regime summary and take rate yet get one (in the background; see derived.ts).
  void recomputeDerived(store, { missing_only: true }).then((r) => r.recomputed && console.error(`derived values computed for ${r.recomputed} products`));
  // Vendor-served actions that will never finish (a call cut short, a customer who never came back) end as expired.
  // Ramp transfers run through an adapter whose webhook hasn't come are read back from the partner.
  const vendorRuns = setInterval(() => {
    sweepVendorActionRuns(store).catch((e) => console.error("vendor action sweep:", (e as Error).message));
    pollRampAdapterTransfers(store).catch((e) => console.error("ramp adapter poll:", (e as Error).message));
    sweepStaleMovements(store).catch((e) => console.error("money movement sweep:", (e as Error).message));
  }, 60 * 1000);
  vendorRuns.unref();
  // App agreements' oversight audits: the next one of each requirement opens when its time comes (agreement-audits.ts).
  const agreementAudits = serialLoop(() => sweepAgreementAudits(store), 60_000, "agreement audits:");
  // Deployed Solana programs' new events go to their firms' webhooks.
  const programEvents = setInterval(() => solana.pollEvents().catch((e) => console.error("solana indexer:", (e as Error).message)), Number(process.env.SOLANA_INDEX_POLL_MS ?? 30_000));
  programEvents.unref();
  // Registered pools' devnet treasuries: their deposits, requests and payments into Mynt's records.
  const treasuryEvents = setInterval(() => treasury.index().catch((e) => console.error("treasury indexer:", (e as Error).message)), Number(process.env.TREASURY_INDEX_POLL_MS ?? 30_000));
  treasuryEvents.unref();
  // Mynt's rebuilds of the treasury template at pools' program ids, one at a time.
  const treasuryBuilds = serialLoop(() => treasury.buildTick(), 60_000, "treasury builds:");
  // Every pool's program, upgrade authority and multisig, against what was registered.
  const treasuryWatch = serialLoop(() => treasury.watch(), Number(process.env.TREASURY_WATCH_POLL_MS ?? 300_000), "treasury watch:");
  process.on("SIGTERM", () => {
    clearInterval(treasuryEvents);
    clearInterval(treasuryBuilds);
    clearInterval(treasuryWatch);
    clearInterval(drift);
    clearInterval(firmChecks);
    clearInterval(vendorRuns);
    clearInterval(agreementAudits);
    clearInterval(programEvents);
    webhooks.stop();
    builds.stopWorker();
    if (builds.workspaces instanceof AppWorkspaces) builds.workspaces.stopWorker();
    bd.stopWorker();
    desk.stopWorker();
    explore.stopWorker();
    review.stopWorker();
    gate.stopWorker();
    productionReviews.stopWorker();
    workflows.stopWorker();
    productHealth.stopWorker();
    liquidity.stopWorker();
    covenants.stopWorker();
    http.close(() => process.exit(0));
  });
} else if (command === "users" && sub === "invite") {
  const email = parseEmail();
  const roles = parseRoles();
  const store = await openStore();
  const invite = await store.upsertInvite(email, roles);
  await store.db.query("UPDATE financial_products.invites SET admin_roles_at = now() WHERE email = $1", [email.toLowerCase()]);
  const warning = await clerkAdmin()?.allow(email);
  if (warning) console.error(`warning: ${email} ${warning}`);
  console.log(JSON.stringify(invite, null, 2));
  await store.close();
} else if (command === "users" && sub === "revoke") {
  const email = parseEmail();
  const store = await openStore();
  const removed = await store.deleteInvite(email);
  await clerkAdmin()?.disallow(email);
  console.log(removed ? `Revoked ${email}` : `${email} was not on the whitelist`);
  await store.close();
} else if (command === "users" && sub === "add") {
  if (!values.name) die(USAGE);
  const roles = parseRoles();
  const store = await openStore();
  const { user, token } = await store.createUser(values.name!, roles);
  console.log(JSON.stringify({ ...user, token }, null, 2));
  console.error("Save this token now; it is stored hashed and cannot be shown again.");
  await store.close();
} else if (command === "users" && sub === "list") {
  const store = await openStore();
  console.log(JSON.stringify({ whitelist: await store.listInvites(), users: await store.listUsers() }, null, 2));
  await store.close();
} else if (command === "hosting" && ["wg-peers", "egress-allowlist", "routes"].includes(sub ?? "")) {
  // Read by the gateway on the platform host to keep WireGuard, its egress proxy and the edge in step.
  const db = openDb();
  const store = await Store.open(db);
  await bootConfidential(db);
  const hosting = await HostingService.open(db, null, hostingConfigFromEnv());
  if (sub === "wg-peers") console.log(await hosting.wireguardPeers());
  else if (sub === "routes")
    console.log((await hosting.routes()).map((r) => `${r.host} {\n\treverse_proxy ${r.upstream}\n}\n`).join("\n"));
  else {
    const hosts = new Set<string>();
    const running = new Set((await hosting.tenants()).filter((t) => t.status === "running").map((t) => t.id));
    for (const h of await hosting.hostedApps()) if (running.has(h.tenant_id)) for (const host of await egressFor(store, hosting, h.app_id)) hosts.add(host);
    console.log([...hosts].sort().join("\n"));
  }
  await store.close();
} else if (command === "solana" && sub === "import-key") {
  // The operator's own keypair file, sealed into the vault; it is read here and never printed.
  const cluster = values.cluster as Cluster;
  if (!(CLUSTERS as readonly string[]).includes(cluster ?? "") || !values.file) die("Usage: mynt solana import-key --cluster <devnet|mainnet> --file <keypair.json>");
  const db = openDb();
  const store = await Store.open(db);
  await bootConfidential(db);
  const solana = await SolanaService.open(db, store);
  const address = await solana.importAuthority(cluster, readFileSync(values.file!, "utf8")).catch((e) => die((e as Error).message));
  console.log(`Sealed the ${cluster} deploy authority ${address} in the vault`);
  await store.close();
} else if (command === "product-health" && (sub === "publisher" || sub === "init")) {
  const programId = values["program-id"] ?? process.env.PRODUCT_HEALTH_PROGRAM_ID ?? die("--program-id <address> is required");
  if (sub === "init" && !values.file) die("Usage: mynt product-health init --program-id <address> --file <upgrade-authority-keypair.json>");
  const db = openDb();
  const store = await Store.open(db);
  await bootConfidential(db);
  const solana = await SolanaService.open(db, store);
  if (sub === "publisher") {
    // Only the address, ever: the key stays sealed.
    console.log((await solana.healthPublisher(programId)).address);
  } else {
    // The upgrade authority's keypair is read here and never printed.
    const secret = (() => {
      try {
        return Uint8Array.from(JSON.parse(readFileSync(values.file!, "utf8")) as number[]);
      } catch {
        return die("That file isn't a Solana keypair");
      }
    })();
    const signature = await initializeHealthProgram(solana, programId, Keypair.fromSecret(secret)).catch((e) => die((e as Error).message));
    console.log(`Initialised the product-health program ${programId} (transaction ${signature})`);
  }
  await store.close();
} else if (command === "confidential" && ["status", "init", "adopt", "rewrap"].includes(sub ?? "")) {
  // Counts, digests and host names only: never a key, a sealed value or what it opens to.
  const db = openDb();
  const store = await Store.open(db);
  const host = await bootConfidential(db).catch((e) => die((e as Error).message));
  if (sub === "init") {
    // The wrapped root is ciphertext that only the attested image can unwrap: safe to print, and the operator needs it.
    const { wrapped_root, stored } = await initialiseHost(db, host).catch((e) => die((e as Error).message));
    if (stored) console.log(`The confidential service made its root; Mynt stored it wrapped and hands it back after every enclave restart. Keep a copy of the wrapped form somewhere safe too (it's ciphertext only the attested enclave can open):\n${wrapped_root}`);
    else console.log(`Set this as the confidential VM's KEYHOUSE_WRAPPED_ROOT metadata value, then restart the VM:\n${wrapped_root}`);
  } else if (sub === "status") {
    const { rows } = await db.query("SELECT host, created_at FROM financial_products.confidential_keys WHERE name = 'vault-keys'");
    const measurements = await host.measurements().catch((e) => ({ error: (e as Error).message }));
    console.log(JSON.stringify({ host: host.kind, measurements, vault_keys_adopted: rows[0] ?? null, legacy_vault_key_set: Boolean(process.env.MYNT_VAULT_KEY) }, null, 2));
  } else if (sub === "adopt") {
    if (host.kind === "local") die("Set CONFIDENTIAL_HOST to the deployed confidential service first: adopting into the local host would protect nothing");
    const r = await adoptVault(db, host).catch((e) => die((e as Error).message));
    console.log(r.adopted ? `The ${r.host} confidential host adopted the vault's key. Restart Mynt, then run \`mynt confidential rewrap\`.` : `Already adopted by the ${r.host} confidential host.`);
  } else {
    const r = await rewrapVault(db, { apply: Boolean(values.apply) }).catch((e) => die((e as Error).message));
    console.log(JSON.stringify(r, null, 2));
    if (r.dry_run) console.error("Dry run: nothing changed. Run again with --apply.");
  }
  await store.close();
} else if (command === "clerk" && sub === "first-party") {
  // One of Mynt's own apps, pre-registered with no consent screen (ClerkAdmin.firstPartyApp). The secret goes only to a
  // file only this user can read; it's never printed.
  const admin = clerkAdmin() ?? die("CLERK_SECRET_KEY is required");
  if (values["update-scopes"]) {
    // An app registered before its scopes included openid: fixed in place, its secret untouched.
    const r = await admin.updateFirstPartyScopes(values["update-scopes"]).catch((e) => die((e as Error).message));
    console.log(`${r.changed ? "Updated" : "Already right:"} '${r.name ?? "?"}' (client id ${r.client_id ?? "?"}) allows scopes: ${r.scopes}`);
    process.exit(0);
  }
  const [, , name, redirectUri] = positionals;
  if (!name || !redirectUri) die("usage: mynt clerk first-party <name> <redirect-uri> [--file <path>]");
  const app = await registerFirstPartyApp(admin, name, redirectUri, { file: values.file }).catch((e) => die((e as Error).message));
  console.log(`Registered '${name}' with Clerk: client id ${app.client_id}. Its secret is in ${app.path} (readable only by you); give it to that app's server, then delete the file.`);
  if (app.consent_screen_enabled) console.error("warning: Clerk kept the consent screen on for it; check the application in Clerk's dashboard");
} else if (command === "clerk" && sub === "sync-workspaces") {
  // Workspaces from before organizations get one each, with their members; a dry run unless --apply. Open invites
  // become Clerk invitations, which email people, only with --send-invites. Counts only; a rerun resumes.
  if (!process.env.CLERK_SECRET_KEY || !process.env.CLERK_PUBLISHABLE_KEY) die("CLERK_SECRET_KEY and CLERK_PUBLISHABLE_KEY are required");
  const store = await openStore();
  const directory = (await orgDirectory(store))!;
  const counts = await new WorkspaceSync(store, directory, {}, { register: false }).backfill(Boolean(values.apply), {
    sendInvites: Boolean(values["send-invites"]),
    redirectUrl: process.env.STUDIO_URL ?? null,
  });
  console.log(JSON.stringify({ ...(values.apply ? {} : { dry_run: true }), sends_invitation_emails: Boolean(values.apply && values["send-invites"]), ...counts }, null, 2));
  await store.close();
} else if (command === "clerk" && sub === "setup") {
  const admin = clerkAdmin() ?? die("CLERK_SECRET_KEY is required");
  // Keep Clerk's allowlist in step with the whitelist (e.g. on a new production instance), and off
  // while public sign-up is on.
  const store = await openStore();
  const invites = await store.listInvites();
  const open = await store.publicSignup();
  await store.close();
  const warnings = await admin.setup({ allowlist: !open });
  for (const invite of invites) {
    const w = await admin.allow(invite.email);
    if (w) warnings.push(`${invite.email} ${w}`);
  }
  for (const w of warnings) console.error(`warning: ${w}`);
  console.log(
    `Clerk: ${warnings.length ? "" : open ? "allowlist off (public sign-up), " : "allowlist on, "}dynamic client registration on, PKCE required, audience claims on; ` +
      `${invites.length} whitelisted email(s) synced to the allowlist`,
  );
} else {
  die(USAGE);
}
