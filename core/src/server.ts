import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import {
  countBy,
  filterProducts,
  HORIZONS,
  LIQUIDITY,
  PRODUCT_LINES,
  RETURN_TYPES,
  RISK_LEVELS,
  type FinancialProduct,
} from "./catalog.js";
import { attributionFor, offersFor, registerGtmTools } from "./gtm.js";
import { registerAdminTools, type AdminContext } from "./admin.js";
import { registerCodingAgentAdminTools, registerCodingAgentTools } from "./builds.js";
import { AppWorkspaces, registerAppWorkspaceTools } from "./app-workspaces.js";
import { registerAppKindTools } from "./app-kinds.js";
import { registerAppIdeaAdminTools, registerAppIdeaTools } from "./app-ideas.js";
import { registerProductIdeaAdminTools, registerProductIdeaTools } from "./product-ideas.js";
import { registerChatSessionTools } from "./chat-sessions.js";
import { registerRepoAccessNoticeTools, registerRepoApprovalAdminTools } from "./repo-approvals.js";
import { registerBdAdminTools, registerBdAgentTools, registerConnectTools } from "./bd.js";
import { feasibilityCheck, registerDeskTools, type DeskService } from "./desk.js";
import { registerReviewTools } from "./review.js";
import { registerExploreTools } from "./explore.js";
import { registerDefinitionTools } from "./definition-tools.js";
import { driftDependents } from "./pins.js";
import { blockingComponents, ComponentSchema, partnerGaps, PartyBindingSchema, productRegime, validateComposition } from "./regime.js";
import { rederiveProduct } from "./derived.js";
import { accessStatus, BuildTermsSchema, coveringLicenses, EXPERIENCE_ACTIONS, lintExperience, productEntity } from "./access.js";
import { runProductTests } from "./product-tests.js";
import { COURT_LEVELS, findLicenses, LEGISLATIVE_KINDS, normalizeModel, PRODUCT_ACTIONS, summarizeModel, type Regulator } from "./regulatory.js";
import { DEFAULT_FIELDS, resolveFields, TEMPLATE_KINDS, type TemplateKind } from "./grc.js";
import {
  ACCESS_MODES,
  DuplicateError,
  effectiveRoles,
  PRODUCT_ROLES,
  type App,
  type ProductRecord,
  type Role,
  type Store,
  type User,
} from "./store.js";
import { registerFirmTools, registerMarketplaceTools, registerRosterTools } from "./marketplace.js";
import { registerLicenseProviderTools, registerSponsorshipBuilderTools } from "./sponsorships.js";
import { missingAgreementText, registerAppAgreementTools, uncoveredSponsors } from "./app-agreements.js";
import { registerRiskRegisterTools } from "./risk-register.js";
import { registerEntityDriveTools } from "./entity-drive.js";
import { registerSecretarialTools } from "./secretarial.js";
import { registerRiskModelTools } from "./risk-models.js";
import { registerRiskDetailTools } from "./risk-detail.js";
import { registerRiskGradingTools } from "./risk-grading.js";
import { registerAgreementEsignTools } from "./agreement-esign.js";
import { registerEsignAdminTools, type EsignSettings } from "./esign-settings.js";
import { registerAgreementAuditTools } from "./agreement-audits.js";
import { registerAgreementSlaTools } from "./agreement-slas.js";
import { registerMoneyRailTools } from "./money-rails.js";
import { registerCustomerTools } from "./customer-events.js";
import { registerFirmCheckAdminTools } from "./firm-check-tools.js";
import { registerProductHealthTools } from "./product-health-tools.js";
import { registerPartnerKitTools } from "./partner-kit.js";
import { registerConfidentialAdminTools, registerConfidentialTools } from "./confidential/governance.js";
import { registerFirmNoticeTools } from "./firm-notices.js";
import { hasLiquidityRole, registerLiquidityTools, rolesFrom } from "./liquidity-tools.js";
import { registerTreasuryTools } from "./treasury-tools.js";
import { driftFor, registerCovenantTools } from "./covenants.js";
import { registerRampAdapterTools } from "./ramp-adapters/index.js";
import { registerConformanceTools, registerFirmWebhookTools, registerServiceTypeCatalog, registerVendorAdminTools, registerVendorInnovatorTools, registerVendorTools } from "./vendors.js";
import { registerServiceTools, registerServiceTypeRequestAdminTools, registerServiceVendorTools } from "./services.js";
import { registerVendorOnboardingTools } from "./vendor-onboarding.js";
import { registerRegulatedFirmOnboardingTools } from "./regulated-firm-onboarding.js";
import { registerProductRequestInnovatorTools, registerProductRequestTools, requestOffersFor } from "./product-requests.js";
import { registerVersioningTools } from "./versions.js";
import { productStage } from "./store.js";
import { publishGate, promoteToProduction, registerProductStageTools } from "./product-stages.js";
import { registerTakeRateAdminTools, registerTakeRateTools } from "./take-rates.js";
import { developerReadiness, emitProductEvent, ensureRelease, registerRuntimeInnovatorTools, registerRuntimeTools } from "./runtime.js";
// SDKs and experiences (developer build layer)
import { experienceStructure, registerBuildTools } from "./build.js";
import { registerJourneyTools } from "./journeys-tools.js";
import { createdWorkspaces, memberApp, personalWorkspace, registerInvitationTools, registerWorkspaceAdminTools, registerWorkspaceTools, retryOffboards, workspaceRole, type OffboardServices } from "./workspaces.js";
import { registerWorkspaceComplianceTools } from "./workspace-compliance.js";
import { registerWorkspacePnlTools } from "./workspace-pnl.js";
import { registerLinkedAccountsTools } from "./linked-accounts.js";
import { registerHostingAdminTools, registerHostingTools } from "./hosting-tools.js";
import { registerSolanaAdminTools, registerSolanaTools } from "./solana/tools.js";
import { registerMainnetGateTools } from "./solana/mainnet-gate.js";
import { registerOpsTools } from "./ops.js";
import { registerPlatformAdminTools } from "./platform-admin.js";
import { registerPlatformKeyTools } from "./platform-keys.js";
import { registerPlatformSettingTools } from "./platform-settings.js";
import { registerBenchmarkTools } from "./benchmarks.js";
import { registerAppRemovalTools } from "./app-removal.js";
import { registerModuleTools } from "./modules.js";
import { effectiveStages, registerPromotionAdminTools, registerPromotionTools } from "./promotions.js";
import { registerProductionReviewAdminTools, registerProductionReviewTools } from "./production-reviews.js";
import { registerWorkflowRunTools } from "./workflow-runs.js";
import { registerAttentionTools } from "./attention.js";
import { isProduction, NOT_PRODUCTION } from "./promotion-schema.js";

// The name MCP clients show for this server.
export const SERVER_NAME = "mynt";

const json = (value: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
});
const fail = (error: string) => ({ ...json({ error }), isError: true });

const productFields = {
  name: z.string().min(1),
  product_line: z.enum(PRODUCT_LINES),
  category: z.string().min(1).describe("A category admins have defined for this product line (see list_product_categories)"),
  region: z.string().describe("A region admins have defined: 'global' or a country code such as IN (see list_regions)"),
  risk_level: z.enum(RISK_LEVELS),
  liquidity: z.enum(LIQUIDITY),
  typical_horizon: z.enum(HORIZONS),
  return_type: z.enum(RETURN_TYPES),
  regulator: z.string(),
  description: z.string(),
  key_features: z.array(z.string()),
};

// Tools are registered per user, so each role only sees what it is allowed to call. Roles nest
// (admin > builder > consumer). Innovators and developers are one role, the builder: each name implies the
// other, so both compose and publish products and build apps on them. Vendors and licence providers are peers
// of builders with their own tools only, and admins are all of them. Guests (no token) get the read-only
// catalog tools.
export function createServer(store: Store, user: User | null = null, ctx: AdminContext = {}): McpServer {
  const server = new McpServer({ name: SERVER_NAME, title: "Mynt: financial products", version: "0.6.0" });
  // Licence-provider powers need standing at the firm (store.ts, rolesWithStanding): a user read from the store already
  // has license_provider dropped while it's pending acceptance; one flagged pending is held to that here too.
  const held = (user?.licence_provider_pending ? user.roles.filter((r) => r !== "license_provider") : user?.roles) ?? [];
  const roles = effectiveRoles(held);
  const has = (role: Role) => roles.includes(role);
  // The roles held in the account's own right, as if it weren't an admin. Mynt admins have no access to end customers'
  // data, so what reads it by firm goes by these: an admin's implied licence-provider role reads no sponsor's customers
  // (customer-events.ts, and list_money_movements in money-rails.ts).
  const ownHas = (role: Role) => effectiveRoles(held.filter((r) => r !== "admin")).includes(role);

  registerCatalogTools(server, store, user);
  // A connector agent run: the public catalogue plus its own tools, nothing a person's role would give.
  if (ctx.bdRun && ctx.bd) {
    registerBdAgentTools(server, ctx.bd, ctx.bdRun.id);
    return server;
  }
  // A vendor or licence provider (no consumer role) gets the public catalogue, its firm and its own tools.
  const peerOnly = (has("vendor") || has("license_provider") || has("liquidity_provider")) && !has("consumer");
  if (user && ctx.bd && !peerOnly) registerConnectTools(server, ctx.bd, user);
  if (user && !peerOnly) registerProductRequestTools(server, store, user);
  if (has("consumer")) registerConsumerTools(server, store, user!);
  // Anyone signed in may have been invited to a workspace (as a developer or a user), and answers it themselves.
  if (user) registerInvitationTools(server, store, user, ctx.clerkAdmin ?? null);
  if (user && ctx.identity) registerLinkedAccountsTools(server, user, ctx.identity);
  // Their own studio chats (product chats, Earn chats), kept on Mynt as sessions of events; only they read them (chat-sessions.ts).
  if (user) registerChatSessionTools(server, store, user);
  if (has("developer")) {
    registerDeveloperTools(server, store, user!);
    // Leaving a workspace cuts access at once: builds stop, VM logins to its hosting are revoked (workspaces.ts offboard).
    registerWorkspaceTools(server, store, user!, { clerk: ctx.clerkAdmin ?? null, offboarding: offboardingServices(ctx) });
    registerWorkspaceComplianceTools(server, store, user!);
    // The workspace's profit and loss: its apps' money against building and running them (workspace-pnl.ts).
    registerWorkspacePnlTools(server, store, user!);
    // Promotion between stages (promotions.ts) and what needs attention in a workspace (attention.ts).
    registerPromotionTools(server, store, user!);
    // The full code review a build needs before Production (production-reviews.ts): asked by the workspace's owners
    // and admins, read by its members; Mynt admins ask, stop and read across workspaces.
    if (ctx.productionReviews) registerProductionReviewTools(server, user!, ctx.productionReviews, { admin: has("admin") });
    // Workflow runs (workflow-runs.ts): multi-step jobs the coding agent works on and Mynt judges, started from the
    // builder chat's workflow commands; read by the app's workspace, stopped by whoever started one or its managers.
    if (ctx.workflows) registerWorkflowRunTools(server, user!, ctx.workflows, { admin: has("admin") });
    registerAttentionTools(server, store, user!);
    registerBuildTools(server, store, user!);
    registerJourneyTools(server, store, user!);
    if (ctx.hosting) registerHostingTools(server, store, user!, ctx.hosting, ctx.builds ?? null, ctx.vendors ?? {});
    if (ctx.modules) registerModuleTools(server, store, user!, ctx.modules);
    registerGtmTools(server, store, user!);
  }
  if (has("innovator")) {
    registerInnovatorTools(server, store, user!, ctx.desk ?? null);
    if (ctx.desk) registerDeskTools(server, store, user!, ctx.desk);
    if (ctx.explore) registerExploreTools(server, store, user!, ctx.explore);
    registerVersioningTools(server, store, user!, productFields);
    registerMarketplaceTools(server, store, user!);
    registerProductRequestInnovatorTools(server, store, user!);
    registerRuntimeInnovatorTools(server, store, user!);
    registerTakeRateTools(server, store, user!);
    registerDefinitionTools(server, store, user!, { admin: has("admin") });
    registerVendorInnovatorTools(server, store, user!, { admin: has("admin") });
    registerSponsorshipBuilderTools(server, store, user!);
  }
  if (has("vendor") || has("innovator")) registerServiceTypeCatalog(server, store);
  // Services, the third kind built on Mynt (services.ts): the contract a build reads, a service's own workspace, and
  // asking Mynt for a service type that doesn't exist yet. Services work like apps until they are listed: anyone who
  // builds apps creates one, builds it and has Mynt test it; listing it needs a firm and the vendor role (promotions.ts).
  if (user && (has("vendor") || has("developer"))) {
    registerServiceTools(server, store, user, ctx.hosting ?? null);
    registerServiceVendorTools(server, store, user, ctx.hosting ?? null, ctx.vendors ?? {});
    registerConformanceTools(server, store, user, { ...ctx.vendors, admin: has("admin"), vendor: has("vendor") });
  }
  // A licence provider's own alerts arrive on its firm's webhooks; builders get these tools with their vendor tools.
  if (has("license_provider") && !has("innovator")) registerFirmWebhookTools(server, store, user!);
  // A vendor's or licence provider's firm (an admin registers it): its record and licences, once.
  if ((has("vendor") || has("license_provider") || has("liquidity_provider")) && !has("innovator")) registerFirmTools(server, store, user!);
  if (has("license_provider")) {
    // Its roster fills the stakeholders its licences mandate, which products it sponsors rest on.
    if (!has("innovator")) registerRosterTools(server, store, user!);
    registerLicenseProviderTools(server, store, user!);
  }
  // The customers' audit trail (customer-events.ts): an app's workspace owners and admins read their app's customers by
  // reference; a product's own firm and its licence providers read them by pseudonym. Mynt admins have no access to end
  // customers' data: an admin gets these tools as the builder it also is, and reads only what it would without the admin
  // role (the app's workspace it owns or administers, its own firm's products, or its firm's sponsorships if it holds
  // the licence-provider role in its own right); anything else is refused as for any outsider.
  if (has("developer") || has("license_provider"))
    registerCustomerTools(server, store, user!, { licenceProvider: ownHas("license_provider"), builder: has("innovator"), developer: has("developer") });
  if (has("license_provider") || has("admin") || has("innovator"))
    registerMoneyRailTools(server, store, user!, { admin: has("admin"), licenceProvider: has("license_provider"), sponsorReads: ownHas("license_provider"), builder: has("innovator") });
  if (has("vendor")) {
    registerVendorTools(server, store, user!, { ...ctx.vendors, admin: has("admin") });
    registerRampAdapterTools(server, store, user!, { admin: has("admin"), vendors: ctx.vendors });
  }
  // Where a vendor's onboarding stands: its own firm's, or (admins) any vendor firm's (vendor-onboarding.ts).
  if (user && (has("vendor") || has("admin"))) registerVendorOnboardingTools(server, store, user, { admin: has("admin") });
  // Where a regulated firm's onboarding stands: its own, or (admins) any firm's (regulated-firm-onboarding.ts).
  if (user && (has("license_provider") || has("admin"))) registerRegulatedFirmOnboardingTools(server, store, user, { admin: has("admin") });
  if (user && hasLiquidityRole(rolesFrom(user))) {
    registerLiquidityTools(server, store, user, rolesFrom(user), ctx.productHealth ?? null, { treasury: ctx.treasury ?? null, identity: ctx.identity ?? null });
    // On-chain treasuries (devnet): Mynt prepares unsigned transactions; the person's own wallet signs them.
    if (ctx.treasury) registerTreasuryTools(server, store, user, rolesFrom(user), ctx.treasury, ctx.identity ?? null);
  }
  if (ctx.productHealth && user && (has("license_provider") || has("liquidity_provider") || has("innovator") || has("developer") || has("admin"))) registerProductHealthTools(server, store, user, ctx.productHealth);
  // Every signed-in account reads its firm notices, and can block a recovery at a firm it has been a licence provider at.
  if (user) registerFirmNoticeTools(server, store, user);
  // The confidential service's builds Mynt trusts: the firms that seal their books to it (and pools that rely on it) read
  // them; admins announce or withdraw one.
  if (user && (has("license_provider") || rolesFrom(user).liquidityProvider || has("admin"))) registerConfidentialTools(server, store);
  if (user && has("admin")) registerConfidentialAdminTools(server, store, user);
  // The partner kit: a licence provider connects its ledger and sees pass or fail; admins set endpoints, never see figures.
  if (user && (has("license_provider") || has("admin"))) {
    const health = ctx.productHealth ?? null;
    registerPartnerKitTools(server, store, user, {
      signingKeyOf: async (id) => (health ? health.signingKey(id) : null),
      opts: ctx.vendors,
      admin: has("admin"),
      licenceProvider: has("license_provider"),
      // A live key change a second member approved: the requester's own checks again, then recorded.
      registerLiveKey: health
        ? async (requester, publicKey, approvedBy, tx) => {
            const entityId = await health.checkSigningKey(requester, publicKey);
            return health.registerSigningKeyFor(entityId, publicKey, requester.id, approvedBy, tx);
          }
        : undefined,
    });
  }
  // Business agreements between an app's workspace and the licence providers and vendors behind its products (app-agreements.ts).
  if (user && (has("developer") || has("license_provider") || has("vendor"))) {
    const sides = { app: has("developer"), counterparty: has("license_provider") || has("vendor") };
    registerAppAgreementTools(server, store, user, sides, ctx.esign ?? null);
    // Licence providers' agreement templates, and signing program agreements by e-signature (agreement-esign.ts).
    // (the templates only for licence providers: a vendor's terms are its offering's standard terms).
    registerAgreementEsignTools(server, store, user, ctx.esign ?? null, { ...sides, licenceProvider: has("license_provider") });
  }
  // Admins set e-signature up from Mynt Studio: the service's key, its webhook, test mode (esign-settings.ts).
  if (user && has("admin") && typeof (ctx.esign as Partial<EsignSettings> | null | undefined)?.setKey === "function") registerEsignAdminTools(server, store, user, ctx.esign as EsignSettings);
  // Oversight audits a licence provider runs on an app under a program agreement with its firm (agreement-audits.ts).
  if (user && (has("developer") || has("license_provider"))) registerAgreementAuditTools(server, store, user, { app: has("developer"), counterparty: has("license_provider") });
  // Service levels a licence provider sets on a program agreement with its firm, and their breaches (agreement-slas.ts).
  if (user && (has("developer") || has("license_provider"))) registerAgreementSlaTools(server, store, user, { app: has("developer"), counterparty: has("license_provider") });
  // A risk register for apps and financial products: kept by the app's workspace or the product's firm, read by its sponsors (risk-register.ts).
  // Mynt admins keep the platform's own register and read every register's open risks (admin_list_risks).
  if (user && (has("developer") || has("license_provider") || has("admin"))) registerRiskRegisterTools(server, store, user, { builder: has("developer"), sponsor: has("license_provider"), admin: has("admin") });
  // One risk in full, and what its keeper adds under it: scoring factors, treatment tasks, controls and links (risk-detail.ts).
  if (user && (has("developer") || has("license_provider") || has("admin"))) registerRiskDetailTools(server, store, user, { builder: has("developer"), sponsor: has("license_provider"), admin: has("admin") });
  // Legal entities' drives and secretarial calendars (entity-drive.ts, secretarial.ts): the workspaces that act for an
  // entity keep them, its members read them, sponsors read only folders shared with them, Mynt admins read all. Apart
  // from product compliance, which never reads them. Every account but a consumer-only one gets the tools.
  if (user && roles.some((r) => r !== "consumer")) {
    registerEntityDriveTools(server, store, user, { admin: has("admin"), documents: ctx.entityDocuments });
    registerSecretarialTools(server, store, user, { admin: has("admin") });
  }
  // How every risk is graded: levels, score bands and the residual method, versioned; Mynt admins only (risk-grading.ts).
  if (user && has("admin")) registerRiskGradingTools(server, store, user);
  // Mynt admins keep the platform's own risk models, per risk area, versioned and validated (risk-models.ts).
  if (user && has("admin")) registerRiskModelTools(server, store, user);
  if (ctx.covenants && user && has("license_provider")) registerCovenantTools(server, store, user, ctx.covenants);
  if (has("developer") && ctx.builds) registerCodingAgentTools(server, store, user!, ctx.builds, ctx.identity ?? null);
  // The builder chat's long-running workspaces, on a Mynt that has them (app-workspaces.ts).
  const appWorkspaces = ctx.appWorkspaces ?? (ctx.builds?.workspaces instanceof AppWorkspaces ? ctx.builds.workspaces : null);
  if (has("developer") && appWorkspaces) registerAppWorkspaceTools(server, store, user!, appWorkspaces);
  // Starting points for common finance apps, for start_build's kind (app-kinds.ts).
  if (has("developer") && ctx.builds) registerAppKindTools(server);
  // Specific app ideas on those kinds, kept in Postgres by admins (app-ideas.ts).
  if (has("developer")) registerAppIdeaTools(server, store, { admin: has("admin") });
  // Ideas for new financial products a firm could define, kept in Postgres by admins (product-ideas.ts).
  if (has("developer")) registerProductIdeaTools(server, store, { admin: has("admin") });
  // Repository connections wait for an admin's approval (repo-approvals.ts): who asked sees the decisions; admins decide.
  if (user && (ctx.builds || ctx.desk) && (has("developer") || has("innovator"))) registerRepoAccessNoticeTools(server, store, user.id);
  if (user && (ctx.builds || ctx.desk) && has("admin")) registerRepoApprovalAdminTools(server, store, user.id, ctx.builds?.repos ?? ctx.desk?.repos ?? null);
  if (has("developer") && ctx.solana) registerSolanaTools(server, store, user!, ctx.solana);
  if (has("developer") && ctx.solana && ctx.gate) registerMainnetGateTools(server, store, user!, ctx.gate, ctx.solana, { admin: has("admin") });
  if (has("admin")) {
    registerAdminTools(server, store, user!, ctx);
    registerPromotionAdminTools(server, store, user!);
    // Any workspace's members, by its owners' rules and through its organization (workspaces.ts membershipOps).
    registerWorkspaceAdminTools(server, store, user!, { clerk: ctx.clerkAdmin ?? null, offboarding: offboardingServices(ctx) });
    server.registerTool(
      "retry_offboard",
      {
        title: "Finish cutting someone off from a workspace",
        description:
          "Admin: run again the steps of a workspace offboarding that didn't all succeed (a sandbox or VM provider was down): stopping their builds, revoking VM logins. The worker retries on its own every few minutes; this does it now. Without filters, every pending one.",
        inputSchema: { workspace_id: z.string().uuid().optional(), user_id: z.string().uuid().optional() },
      },
      async ({ workspace_id, user_id }) => {
        // An admin's retry takes failed ones too, and ones not yet due.
        const done = await retryOffboards(store, offboardingServices(ctx), { workspace_id, user_id, force: true });
        await store.audit(user!.id, "retry_offboard", workspace_id ?? "all", { user_id: user_id ?? null, retried: done.length });
        return { content: [{ type: "text" as const, text: JSON.stringify({ retried: done }, null, 2) }] };
      },
    );
    if (ctx.hosting) registerHostingAdminTools(server, store, user!, ctx.hosting);
    registerTakeRateAdminTools(server, store, user!);
    registerAppIdeaAdminTools(server, store, user!);
    registerProductIdeaAdminTools(server, store, user!);
    registerVendorAdminTools(server, store, user!);
    // Admins hold every role, so the requests list is already theirs (it shows them everyone's).
    registerServiceTypeRequestAdminTools(server, store, user!);
    registerFirmCheckAdminTools(server, store, user!);
    if (!has("vendor")) registerRampAdapterTools(server, store, user!, { admin: true, vendors: ctx.vendors });
    if (ctx.builds) registerCodingAgentAdminTools(server, ctx.builds);
    if (ctx.productionReviews) registerProductionReviewAdminTools(server, user!, ctx.productionReviews);
    if (ctx.solana) registerSolanaAdminTools(server, store, user!, ctx.solana);
    registerAppRemovalTools(server, store, user!, ctx.solana ?? null);
    if (ctx.bd) registerBdAdminTools(server, ctx.bd, (action, target, details = {}) => store.audit(user!.id, action, target, details));
    if (ctx.review) registerReviewTools(server, ctx.review, user!);
    registerOpsTools(server, store.db);
    // Every workspace, app and financial product, for the Studio's Admin area (read-only; platform-admin.ts).
    registerPlatformAdminTools(server, store.db);
    // Platform settings: the key vault for Mynt's own keys (platform-keys.ts; never a value in an answer) and the
    // operational settings (platform-settings.ts). The e-signature key is checked with its service on the way in.
    const esignHooks = typeof (ctx.esign as Partial<EsignSettings> | null | undefined)?.setKey === "function" ? (ctx.esign as EsignSettings) : null;
    registerPlatformKeyTools(server, store, user!, ctx.platformKeys ?? esignHooks?.keys ?? null, esignHooks);
    registerPlatformSettingTools(server, store, user!, ctx.operationalSettings ?? null);
    // Agent benchmarks (benchmarks.ts): started only by an admin, with an explicit cap.
    registerBenchmarkTools(server, store, user!, ctx.benchmarks ?? null);
  }

  return server;
}

function registerCatalogTools(server: McpServer, store: Store, user: User | null) {
  server.registerTool(
    "list_regions",
    {
      title: "Regions",
      description:
        "The geographies products can be offered in, with their regulators and which product lines have a documented launch procedure (defined by admins). Use get_region for the full regulatory picture.",
      inputSchema: { include_inactive: z.boolean().default(false).describe("Admins: include retired regions") },
      annotations: { readOnlyHint: true },
    },
    async ({ include_inactive }) =>
      json(
        (await store.referenceData(include_inactive && user?.roles.includes("admin"))).regions.map(({ ecosystem, procedures, sources, regulatory, ...r }) => ({
          ...r,
          procedures_for: [...new Set(procedures.map((p) => p.product_line))],
        })),
      ),
  );

  server.registerTool(
    "get_product_regime",
    {
      title: "A product's regulatory regime",
      description:
        "The regulated primitives a product is made of and, for each, what it falls under (regulated product types), who supervises it, which licences may provide it, the law recorded against it, who provides it and whether their licence covers it, and the stakeholders that licence mandates. A published product shows its pinned live composition and any drift; its firm and admins can pass working: true for the unpublished working copy.",
      inputSchema: { product_id: z.string(), working: z.boolean().default(false) },
      annotations: { readOnlyHint: true },
    },
    async ({ product_id, working }) => {
      const record = await store.getProduct(product_id);
      const insider = Boolean(record && (record.owner_id === user?.id || user?.roles.includes("admin")));
      if (!record || (record.status !== "published" && !insider)) return fail(`No product '${product_id}'`);
      const live = record.status === "published" && !(working && insider);
      return json({ ...(await productRegime(store, record, { live })), drift: driftFor(record, user), sales_paused: Boolean(record.drift) });
    },
  );

  server.registerTool(
    "get_region",
    {
      title: "Region's regulatory picture",
      description:
        "Everything an innovator needs before launching in a region: its regulators, regulatory ecosystem, the legal procedure for each product line, and official sources.",
      inputSchema: {
        code: z.string(),
        product_line: z.enum(PRODUCT_LINES).optional().describe("Only the launch procedures for this product line"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ code, product_line }) => {
      const region = (await store.referenceData(user?.roles.includes("admin"))).regions.find((r) => r.code === code.trim());
      if (!region) return fail(`No region '${code}'; see list_regions`);
      return json({
        ...region,
        regulatory: summarizeModel(normalizeModel(region.regulatory)),
        procedures: region.procedures.filter((p) => !product_line || p.product_line === product_line),
      });
    },
  );

  const modelFor = async (code: string) => {
    const region = (await store.referenceData(user?.roles.includes("admin"))).regions.find((r) => r.code === code.trim());
    return region && normalizeModel(region.regulatory);
  };

  server.registerTool(
    "get_regulator",
    {
      title: "A regulator in full",
      description:
        "One regulator in a region: the product types and customer personas it supervises, and every licence it grants with its GRC (obligations, filings, risks, controls, repositories, allowed products and segments, mandatory stakeholders).",
      inputSchema: { region: z.string(), regulator_id: z.string() },
      annotations: { readOnlyHint: true },
    },
    async ({ region, regulator_id }) => {
      const model = await modelFor(region);
      if (!model) return fail(`No region '${region}'; see list_regions`);
      const r = model.regulators.find((x) => x.id === regulator_id);
      return r ? json(r) : fail(`No regulator '${regulator_id}' in ${region}; see get_region`);
    },
  );

  server.registerTool(
    "list_legal_instruments",
    {
      title: "Law in a region",
      description:
        "A region's law in two branches: legislative (acts, ordinances, rules, regulations, master directions, circulars, guidelines, notifications, orders) and judiciary (court and tribunal decisions). Narrow by branch, legislative kind, court level, or what an item applies to or interprets.",
      inputSchema: {
        region: z.string(),
        branch: z.enum(["legislative", "judiciary"]).optional(),
        kind: z.enum(LEGISLATIVE_KINDS).optional().describe("Legislative items of this kind"),
        court_level: z.enum(COURT_LEVELS).optional().describe("Judgments from this level of court"),
        applies_to: z
          .string()
          .optional()
          .describe("Only items applying to this regulator, licence, product type or persona id (or legislation a judgment interprets)"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ region, branch, kind, court_level, applies_to }) => {
      const model = await modelFor(region);
      if (!model) return fail(`No region '${region}'; see list_regions`);
      const touches = (item: { applies_to: Record<string, string[]> }) => Object.values(item.applies_to).some((ids) => ids.includes(applies_to!));
      return json({
        legislative:
          branch === "judiciary" || court_level
            ? []
            : model.legal.legislative.filter((l) => (!kind || l.kind === kind) && (!applies_to || l.issued_by === applies_to || touches(l))),
        judiciary:
          branch === "legislative" || kind
            ? []
            : model.legal.judiciary.filter(
                (j) => (!court_level || j.court_level === court_level) && (!applies_to || j.interprets.includes(applies_to) || touches(j)),
              ),
      });
    },
  );

  server.registerTool(
    "find_licenses",
    {
      title: "Which licence do I need?",
      description:
        "Licences in a region that permit an action (issuance, sale, purchase, secondary_sale, repackaging, advice, servicing, underwriting, assessment) on a product category for a customer persona, with the application steps, mandatory stakeholders and filings each brings.",
      inputSchema: {
        region: z.string(),
        category: z.string().optional().describe("A Mynt product category id, e.g. deposits"),
        action: z.enum(PRODUCT_ACTIONS).optional(),
        persona: z.string().optional().describe("A customer persona id from get_regulator"),
        product_type: z.string().optional().describe("A regulated product type id from list_regulated_product_types"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ region, ...q }) => {
      const model = await modelFor(region);
      if (!model) return fail(`No region '${region}'; see list_regions`);
      return json(findLicenses(model, q));
    },
  );

  server.registerTool(
    "list_regulated_product_types",
    {
      title: "Regulated product types in a region",
      description:
        "A region's catalogue of regulated product types (each with its Mynt category, possible actions, and its underlying and wrapper when recorded) and, for each, the regulators that supervise it with the actions they cover. Optionally narrow by category or regulator.",
      inputSchema: {
        region: z.string(),
        category: z.string().optional().describe("A Mynt product category id, e.g. bonds"),
        regulator_id: z.string().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ region, category, regulator_id }) => {
      const model = await modelFor(region);
      if (!model) return fail(`No region '${region}'; see list_regions`);
      const mappings = await store.productMappings(region.trim());
      return json(
        (await store.regulatedProductTypes(region.trim()))
          .filter((p) => !category || p.type_id === category)
          .map(({ region: _r, ...p }) => ({
            ...p,
            supervised_by: mappings.filter((m) => m.product_type_id === p.id).map((m) => ({ regulator_id: m.regulator_id, actions: m.actions })),
          }))
          .filter((p) => !regulator_id || p.supervised_by.some((s) => s.regulator_id === regulator_id)),
      );
    },
  );

  // Where each template kind lives inside a licence's GRC.
  const TEMPLATE_LOCATIONS: Record<TemplateKind, (grc: Regulator["license_types"][number]["grc"]) => { id: string }[]> = {
    control: (g) => g.registers.controls,
    inspection_event: (g) => g.registers.inspection_events,
    policy: (g) => g.repositories.policies,
    risk_model: (g) => g.repositories.risk_models,
    inspection_record: (g) => g.repositories.inspection_history,
  };

  server.registerTool(
    "get_template",
    {
      title: "How to define a required record",
      description:
        "A regulator's template for a record a licensee must keep (a control, policy, risk model, inspection record or inspection event): its guidance, the law behind it, and the full field schema the licensee's own record must follow. Omit template_id to list the licence's templates of that kind.",
      inputSchema: {
        region: z.string(),
        regulator_id: z.string(),
        license_id: z.string(),
        kind: z.enum(TEMPLATE_KINDS),
        template_id: z.string().optional(),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ region, regulator_id, license_id, kind, template_id }) => {
      const model = await modelFor(region);
      if (!model) return fail(`No region '${region}'; see list_regions`);
      const license = model.regulators.find((r) => r.id === regulator_id)?.license_types.find((l) => l._id === license_id);
      if (!license) return fail(`No licence '${license_id}' under '${regulator_id}' in ${region}; see get_regulator`);
      const list = TEMPLATE_LOCATIONS[kind](license.grc) as ({ id: string; name: string } & Record<string, unknown>)[];
      if (!template_id) return json(list.map((t) => ({ id: t.id, name: t.name, mandatory: t.mandatory, guidance: t.guidance })));
      const t = list.find((x) => x.id === template_id);
      if (!t) return fail(`No ${kind} template '${template_id}' in licence '${license_id}'`);
      const { fields, ...rest } = t;
      return json({ ...rest, kind, own_fields: fields, schema: resolveFields(kind, t as never) });
    },
  );

  server.registerTool(
    "list_template_defaults",
    {
      title: "Default record schemas",
      description:
        "The default field schema each template kind starts from (control, policy, risk_model, inspection_record, inspection_event), including its enums, e.g. control type, test method and frequency, test rating.",
      inputSchema: { kind: z.enum(TEMPLATE_KINDS).optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ kind }) => json(kind ? { [kind]: DEFAULT_FIELDS[kind] } : DEFAULT_FIELDS),
  );

  server.registerTool(
    "list_product_categories",
    {
      title: "Product categories",
      description: "The product types products can have, and the product lines each is used in (defined by admins). Lines group products by economic function: credit, securitization, payments, account_operations, custody_settlement, wealth, insurance, guarantees_trade, exchange, derivatives and information.",
      inputSchema: {
        product_line: z.enum(PRODUCT_LINES).optional(),
        include_inactive: z.boolean().default(false).describe("Admins: include retired categories"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ product_line, include_inactive }) =>
      json(
        (await store.referenceData(include_inactive && user?.roles.includes("admin"))).categories.filter(
          (c) => !product_line || c.product_lines.includes(product_line),
        ),
      ),
  );

  server.registerTool(
    "whoami",
    {
      title: "Who am I",
      description:
        "Return the current user, the roles they were granted and what those include (innovator and developer are one builder role, each including the other; builders are consumers). Guests can only browse.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => json(user ? { ...user, effective_roles: effectiveRoles(user.roles) } : { name: "guest", roles: [], effective_roles: [] }),
  );

  server.registerTool(
    "list_products",
    {
      title: "List financial products",
      description:
        "Return published financial products, optionally filtered by product line (credit, securitization, payments, account_operations, custody_settlement, wealth, insurance, guarantees_trade, exchange, derivatives, information), category, region, risk level or a free-text query. Use list_categories to see valid filter values.",
      inputSchema: {
        product_line: z.enum(PRODUCT_LINES).optional(),
        category: z.string().optional().describe("e.g. deposits, mutual_funds, bonds, money_market, derivatives, insurance, credit"),
        region: z.string().optional().describe("IN, US or global; global products are included for every region"),
        risk_level: z.string().optional().describe("low, moderate, high, very_high, not_applicable"),
        query: z.string().optional().describe("Case-insensitive match on name, description and features"),
        developer_ready: z
          .boolean()
          .optional()
          .describe("Developers: true lists only products an app can be built on (developer contract, real regulator, consistent rate data)"),
        limit: z.number().int().min(1).max(100).default(50),
        offset: z.number().int().min(0).default(0),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ limit, offset, developer_ready, ...filter }) => {
      let matches = filterProducts(await store.publishedProducts(), filter);
      if (developer_ready !== undefined) {
        const ready = new Set<string>();
        for (const r of await store.pinnedProducts()) if (developerReadiness(r).ready) ready.add(r.product.id);
        matches = matches.filter((p) => ready.has(p.id) === developer_ready);
      }
      return json({ total: matches.length, offset, limit, products: matches.slice(offset, offset + limit) });
    },
  );

  server.registerTool(
    "get_product",
    {
      title: "Get a financial product",
      description: "Return full details for one product by its id (e.g. 'ppf', 'index-fund'). Innovators can also fetch their own drafts.",
      inputSchema: { id: z.string() },
      annotations: { readOnlyHint: true },
    },
    async ({ id }) => {
      const record = await store.getProduct(id);
      if (record?.status === "published") return json(record.drift ? { ...record.product, sales_paused: true, drift: driftFor(record, user) } : record.product);
      if (record && user && record.owner_id === user.id) return json({ ...record.product, status: record.status, last_test: record.last_test });
      return fail(`No product with id '${id}'`);
    },
  );

  server.registerTool(
    "list_categories",
    {
      title: "List categories and filter values",
      description: "Return the product lines (every line, including those with no products yet), categories, regions and risk levels of published products with counts.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => {
      const products = await store.publishedProducts();
      return json({
        product_lines: Object.fromEntries(PRODUCT_LINES.map((l) => [l, products.filter((p) => p.product_line === l).length])),
        categories: countBy(products, "category"),
        regions: countBy(products, "region"),
        risk_levels: countBy(products, "risk_level"),
      });
    },
  );

  server.registerTool(
    "list_apps",
    {
      title: "List app experiences",
      description: "Return published app experiences that developers have built around financial products.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => json(await Promise.all((await store.publishedApps()).map((app) => resolveApp(store, app)))),
  );

  server.registerResource(
    "catalog",
    "mynt://catalog",
    { title: "Published financial product catalog", mimeType: "application/json" },
    async (uri) => ({
      contents: [{ uri: uri.href, mimeType: "application/json", text: JSON.stringify(await store.publishedProducts(), null, 2) }],
    }),
  );
}

function registerConsumerTools(server: McpServer, store: Store, user: User) {
  server.registerTool(
    "enroll_in_product",
    {
      title: "Enroll in a financial product",
      description:
        "Consumer: start using a published financial product (open, subscribe, apply or invest), on its live version. Pass campaign_id when enrolling from an offer in list_offers.",
      inputSchema: {
        product_id: z.string(),
        amount: z.number().positive().optional().describe("Amount to invest, deposit or borrow, if relevant"),
        campaign_id: z.string().optional().describe("The offer you are responding to, from list_offers"),
      },
    },
    async ({ product_id, amount, campaign_id }) => {
      const product = await store.getProduct(product_id);
      if (product?.status !== "published") return fail(`No published product with id '${product_id}'`);
      if (product.drift) return fail(`New enrollments in '${product_id}' are paused: something it rests on changed (a licence, a party or the firm) and its firm must resolve it`);
      let attribution = null;
      if (campaign_id) {
        const a = await attributionFor(store, user, campaign_id, product_id);
        if ("error" in a) return fail(a.error!);
        attribution = a;
      }
      try {
        const enrollment = await store.createEnrollment(user.id, product_id, amount ?? null, attribution);
        // Enrolling in a product offered for one of the person's requests answers that request.
        await store.closeProductRequestsAnsweredBy(user.id, product_id);
        return json(enrollment);
      } catch (e) {
        if (e instanceof DuplicateError) return fail(e.message);
        throw e;
      }
    },
  );

  server.registerTool(
    "list_offers",
    {
      title: "My offers",
      description:
        "Consumer: live offers from campaigns aimed at you, and products innovators offered for your product requests (those carry request_id instead of campaign_id). Enroll with enroll_in_product, passing the offer's campaign_id if it has one.",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => json([...(await offersFor(store, user)), ...(await requestOffersFor(store, user))]),
  );

  server.registerTool(
    "upgrade_enrollment",
    {
      title: "Upgrade an enrollment",
      description: "Consumer: move one of your enrollments onto the product's latest version (see upgrade_available in list_my_enrollments).",
      inputSchema: { enrollment_id: z.string() },
    },
    async ({ enrollment_id }) => {
      const e = await store.getEnrollment(enrollment_id);
      if (!e || e.user_id !== user.id) return fail(`No enrollment with id '${enrollment_id}'`);
      const record = await store.getProduct(e.product_id);
      if (e.status !== "active" || record?.status !== "published" || e.product_version >= record.version)
        return fail("No upgrade available for this enrollment");
      await store.upgradeEnrollments(e.product_id, e.id);
      return json({ ...(await store.getEnrollment(enrollment_id)), product: record.product });
    },
  );

  server.registerTool(
    "list_my_enrollments",
    {
      title: "List my enrollments",
      description: "Consumer: list the financial products you are enrolled in, with product details.",
      inputSchema: { include_cancelled: z.boolean().default(false) },
      annotations: { readOnlyHint: true },
    },
    async ({ include_cancelled }) => {
      const enrollments = (await store.enrollmentsByUser(user.id)).filter((e) => include_cancelled || e.status === "active");
      return json(
        await Promise.all(
          enrollments.map(async (e) => {
            const record = await store.getProduct(e.product_id);
            return {
              ...e,
              product: record?.product,
              live_version: record?.version,
              upgrade_available: e.status === "active" && record?.status === "published" && e.product_version < record.version,
            };
          }),
        ),
      );
    },
  );

  server.registerTool(
    "cancel_enrollment",
    {
      title: "Cancel an enrollment",
      description: "Consumer: stop using a financial product you are enrolled in.",
      inputSchema: { enrollment_id: z.string() },
      annotations: { destructiveHint: true },
    },
    async ({ enrollment_id }) => {
      const e = await store.getEnrollment(enrollment_id);
      if (!e || e.user_id !== user.id) return fail(`No enrollment with id '${enrollment_id}'`);
      if (e.status === "cancelled") return fail("Enrollment is already cancelled");
      return json(await store.cancelEnrollment(enrollment_id));
    },
  );
}

// Products an app may show: published, and still accessible to the app's developer (access can be
// revoked or suspended by the product's innovator).
async function resolveApp(store: Store, app: App) {
  const owner = await store.getUser(app.owner_id);
  const products = await Promise.all(
    app.product_ids.map(async (id) => {
      const record = await store.getProduct(id);
      const access = record && owner ? await accessStatus(store, owner, record, app.id) : undefined;
      return { id, record, ok: record?.status === "published" && access?.granted === true };
    }),
  );
  return {
    ...app,
    products: products.filter((p) => p.ok).map((p) => p.record!.product),
    unavailable_product_ids: products.filter((p) => !p.ok).map((p) => p.id),
  };
}

// What cutting someone off from a workspace needs from the optional services (workspaces.ts offboard): their builds
// stopped, VM logins revoked. Also the worker's, for retrying (index.ts).
export function offboardingServices(ctx: Pick<AdminContext, "builds" | "hosting">): OffboardServices {
  return {
    ...(ctx.builds ? { stopBuilds: (userId: string, appIds: string[]) => ctx.builds!.stopFor(userId, appIds) } : {}),
    ...(ctx.hosting
      ? {
          vmLoginsOf: async (workspaceId: string, appIds: string[], userId: string) => {
            const tenants = [...(await ctx.hosting!.tenantsHosting(appIds))];
            const own = await ctx.hosting!.tenantOfWorkspace(workspaceId);
            if (own && !tenants.some((t) => t.id === own.id)) tenants.push(own);
            return ctx.hosting!.loginsHeldBy(userId, tenants.map((t) => t.id));
          },
          revokeVmLogin: (tenantId: string, identity: string) => ctx.hosting!.revokeLogin(tenantId, identity),
        }
      : {}),
  };
}

// Developers build software on innovators' products; they never issue, sell or hold funds.
function registerDeveloperTools(server: McpServer, store: Store, user: User) {
  // An app of a workspace the developer belongs to (workspaces.ts).
  // An app experience of the caller's. A service (services.ts) is another kind: it has its own tools (get_service).
  const ownApp = async (id: string) => {
    const app = await memberApp(store, user, id);
    return app?.kind === "service" ? undefined : app;
  };

  // Products an app may include: published, and not private unless this developer was let in. A product in staging
  // only on an app not in production (sandbox builds): `production` says the app is in production.
  const unusable = async (ids: string[], appId: string | null, production = false) => {
    const out: string[] = [];
    for (const id of ids) {
      const record = await store.getProduct(id);
      const stage = record ? productStage(record) : "idea";
      if (record?.archived_at) out.push(`${id} (archived by its firm)`);
      else if (stage === "staging" && production) out.push(`${id} (in staging: sandbox builds only, so not on a production app until its firm promotes it)`);
      else if (stage === "idea") out.push(`${id} (not published)`);
      else if (record && record.access_mode === "private" && !(await accessStatus(store, user, record, appId)).granted) out.push(`${id} (private)`);
    }
    return out;
  };

  // A production app serves real customers, so a product joins it only with what promotion asked of the others: a
  // signed program agreement in force with each licence provider sponsoring it (app-agreements.ts). Null when the
  // products named may be added.
  const needsAgreement = async (app: App, added: string[]) => {
    if (!added.length || !(await isProduction(store.db, app.id))) return null;
    const gaps = await uncoveredSponsors(store.db, store, app, added);
    return gaps.length
      ? `This app is in production, so a product joins it only once its sponsor has signed a program agreement for it. ${gaps.map(missingAgreementText).join("; ")}. Propose one with propose_app_agreement (the app's Agreements tab), and add the product once it's signed`
      : null;
  };

  const experienceFields = {
    disclosures: z.array(z.string().min(1)).optional().describe("Text the experience shows users, e.g. risk warnings the products require"),
    actions: z.array(z.enum(EXPERIENCE_ACTIONS)).min(1).optional().describe("What the experience does with the products (default: display)"),
  };

  server.registerTool(
    "list_buildable_products",
    {
      title: "Products you can build on",
      description:
        "Developer: products you can build experiences on, with each one's stage, product line and category, access mode (open: build and publish; approval: build now, publish once the innovator approves; private: invitation only), build terms and who issues or distributes it. environment 'production' (the default): published products, in production. 'sandbox': also products in staging, which apps in Ideas or Staging may pin for sandbox builds but no production app may use (promote_app refuses until the product is in production).",
      inputSchema: {
        product_line: z.enum(PRODUCT_LINES).optional(),
        query: z.string().optional(),
        access_mode: z.enum(ACCESS_MODES).optional(),
        environment: z.enum(["production", "sandbox"]).default("production").describe("sandbox: include products in staging, for sandbox builds only"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ product_line, query, access_mode, environment }) => {
      const q = query?.toLowerCase();
      const out = [];
      const staging = environment === "sandbox" ? (await store.stagingProducts()).map((r) => r.product) : [];
      for (const p of [...(await store.publishedProducts()), ...staging]) {
        if (product_line && p.product_line !== product_line) continue;
        if (q && !`${p.name} ${p.description}`.toLowerCase().includes(q)) continue;
        const record = (await store.getProduct(p.id))!;
        if (record.archived_at) continue;
        if (access_mode && record.access_mode !== access_mode) continue;
        const access = await accessStatus(store, user, record, null);
        if (record.access_mode === "private" && !access.granted) continue;
        const entity = await productEntity(store, record);
        out.push({
          id: p.id,
          name: p.name,
          product_line: p.product_line,
          category: p.category,
          region: p.region,
          stage: productStage(record),
          action: record.action,
          by: entity?.name ?? (record.owner_id ? null : "Mynt reference catalogue"),
          access_mode: record.access_mode,
          access: access.via,
          build_terms: { ...BuildTermsSchema.parse({}), ...record.build_terms },
        });
      }
      return json(out);
    },
  );

  server.registerTool(
    "get_developer_contract",
    {
      title: "A product's developer contract",
      description:
        "Developer: exactly what you can build against on a product's live version: its offers per customer segment (eligibility, terms, rates, fees and customer-facing limits), the actions your app may trigger and where each runs (client: the provider's hosted flow on the customer's device, with the consent purpose it needs; server: idempotent calls from your backend), the lifecycle events you can listen to, the consent purposes and documents you must show. Frozen per published version; contract_hash changes when it does.",
      inputSchema: { product_id: z.string() },
      annotations: { readOnlyHint: true },
    },
    async ({ product_id }) => {
      const record = await store.getProduct(product_id);
      if (record?.status !== "published") return fail(`No published product '${product_id}'`);
      const access = await accessStatus(store, user, record, null);
      if (record.access_mode === "private" && !access.granted) return fail(`'${product_id}' is private; ask its innovator for an invitation`);
      if (!record.pins?.contract) return fail(`'${product_id}' was published without a v2 definition, so it has no developer contract yet; use get_product_sdk`);
      return json({ ...record.pins.contract, access: { mode: record.access_mode, status: access.via }, sales_paused: Boolean(record.drift) });
    },
  );

  server.registerTool(
    "get_product_sdk",
    {
      title: "Integration kit for a product",
      description:
        "Developer: what you need to build on a product: its data shape, sample data for a sandbox, the actions and hand-offs you may use, the disclosures and branding you must show, and your access status.",
      inputSchema: { product_id: z.string() },
      annotations: { readOnlyHint: true },
    },
    async ({ product_id }) => {
      const record = await store.getProduct(product_id);
      // In staging too: its kit is for sandbox builds (no production app may use it yet).
      if (!record || productStage(record) === "idea") return fail(`No published product '${product_id}'`);
      const access = await accessStatus(store, user, record, null);
      if (record.access_mode === "private" && !access.granted) return fail(`'${product_id}' is private; ask its innovator for an invitation`);
      const entity = await productEntity(store, record);
      const terms = { ...BuildTermsSchema.parse({}), ...record.build_terms };
      return json({
        product: record.product,
        version: record.version,
        stage: productStage(record),
        ...(productStage(record) === "staging" ? { sandbox_only: "In staging: for sandbox builds only; no production app may use it until its firm promotes it" } : {}),
        issued_or_distributed_by: entity?.name ?? null,
        action: record.action,
        underlying_product_ids: record.underlying_product_ids,
        access: { mode: record.access_mode, status: access.via },
        build_terms: terms,
        contract: record.pins?.contract ?? null,
        integration: {
          data_shape: Object.fromEntries(Object.entries(record.product).map(([k, v]) => [k, Array.isArray(v) ? "string[]" : typeof v])),
          sandbox_sample: { ...record.product, sandbox: true },
          actions: Object.fromEntries(
            EXPERIENCE_ACTIONS.map((a) => [a, terms.permitted_actions.includes(a) ? "permitted" : "not permitted"]),
          ),
          hand_off:
            "Onboarding, KYC and payments happen in the innovator's own regulated flow: deep_link or initiate_onboarding pass the user there. Experiences never collect funds or financial data themselves.",
          generated_clients: "create_sdk with this product, then generate_sdk_release, for an OpenAPI document and typed TypeScript/Python clients.",
        },
      });
    },
  );

  server.registerTool(
    "create_app",
    {
      title: "Create an app experience",
      description:
        "Developer: create a draft app experience (e.g. a retirement planner or first-salary starter kit) on published products, in one of your workspaces (everyone in it can work on it). Declare what it does (actions) and the disclosures it shows; check_experience tells you whether it meets each product's terms.",
      inputSchema: {
        workspace_id: z
          .string()
          .optional()
          .describe("The workspace it belongs to (list_workspaces). Omitted: the workspace you created, or a new one of your own if you created none"),
        name: z.string().trim().min(1).max(200),
        description: z.string().trim().min(1).max(4000),
        audience: z.string().trim().min(1).max(500).describe("Who the experience is for, e.g. 'first-time investors in India'"),
        product_ids: z.array(z.string().trim().min(1)).min(1),
        ...experienceFields,
      },
    },
    async ({ workspace_id, ...fields }) => {
      // A product named twice is one product (the studio's picker may send repeats).
      fields = { ...fields, product_ids: [...new Set(fields.product_ids)] };
      let workspace = workspace_id;
      if (workspace) {
        if (!(await workspaceRole(store.db, workspace, user.id))) return fail(`No workspace of yours with id '${workspace}'`);
      } else {
        // Never a workspace they were invited into: only one they created (their own, made now if they have none).
        const mine = await createdWorkspaces(store.db, user.id);
        if (mine.length > 1) return fail("You created several workspaces: say which one this app goes in with workspace_id (list_workspaces)");
        workspace = mine[0] ?? (await personalWorkspace(store.db, user.id));
      }
      const bad = await unusable(fields.product_ids, null);
      if (bad.length) return fail(`Products not available: ${bad.join(", ")}`);
      const app = await store.createApp(user.id, fields, workspace);
      await store.audit(user.id, "create_app", app.id, { workspace_id: workspace });
      return json(app);
    },
  );

  server.registerTool(
    "update_app",
    {
      title: "Update an app experience",
      description:
        "Developer: change one of your app experiences. Only fields you pass are changed. On an app in production, a product is added only once the app has a signed program agreement in force with each licence provider sponsoring it (propose_app_agreement); until then it's refused, naming the product and the sponsor.",
      inputSchema: {
        app_id: z.string(),
        name: z.string().min(1).optional(),
        description: z.string().min(1).optional(),
        audience: z.string().min(1).optional(),
        product_ids: z.array(z.string()).min(1).optional(),
        ...experienceFields,
      },
    },
    async ({ app_id, ...changes }) => {
      const app = await ownApp(app_id);
      if (!app) return fail(`No app with id '${app_id}'`);
      const bad = await unusable(changes.product_ids ?? [], app.id, await isProduction(store.db, app.id));
      if (bad.length) return fail(`Products not available: ${bad.join(", ")}`);
      const uncovered = await needsAgreement(app, (changes.product_ids ?? []).filter((id) => !app.product_ids.includes(id)));
      if (uncovered) return fail(uncovered);
      const defined = Object.fromEntries(Object.entries(changes).filter(([, v]) => v !== undefined));
      return json(await store.saveApp({ ...app, ...defined }));
    },
  );

  server.registerTool(
    "list_my_apps",
    {
      title: "List my app experiences",
      description:
        "Developer: the app experiences of every workspace you belong to (or of one, with workspace_id), drafts included, each with its stage: idea, staging or production. A new app starts as an idea; its stage changes only when the workspace's owners or admins promote it (promote_app, after Mynt's checks: get_promotion_checks) or demote it (demote_app).",
      inputSchema: { workspace_id: z.string().optional().describe("Only this workspace's apps") },
      annotations: { readOnlyHint: true },
    },
    async ({ workspace_id }) => {
      if (workspace_id && !(await workspaceRole(store.db, workspace_id, user.id))) return fail(`No workspace of yours with id '${workspace_id}'`);
      const apps = await store.appsVisibleTo(user.id, workspace_id);
      const stages = await effectiveStages(store.db, apps);
      return json(apps.map((a) => ({ ...a, stage: stages.get(a.id) ?? "idea" })));
    },
  );

  // Access per product and the terms lint, for one of the developer's apps.
  const readiness = async (app: App) => {
    const records = (await Promise.all(app.product_ids.map((id) => store.getProduct(id)))).filter(Boolean) as ProductRecord[];
    const access = await Promise.all(
      app.product_ids.map(async (id) => {
        const record = records.find((r) => r.product.id === id);
        if (record?.status !== "published") return { product_id: id, granted: false, status: record && productStage(record) === "staging" ? "staging" : "unavailable" };
        const a = await accessStatus(store, user, record, app.id);
        return { product_id: id, granted: a.granted, status: a.via, request_id: a.request_id };
      }),
    );
    const published = records.filter((r) => r.status === "published");
    // A structured experience's disclosure blocks render the products' required disclosures.
    const structure = await experienceStructure(store, app, published);
    return { access, lint: lintExperience({ ...app, disclosures: [...app.disclosures, ...structure.rendered_disclosures] }, published), structure };
  };

  server.registerTool(
    "check_experience",
    {
      title: "Check an experience against the products' terms",
      description:
        "Developer: for one of your apps, whether you have access to each product and whether the experience meets each product's build terms (permitted actions, required disclosures, banned wording), plus structural checks of its experience definition (see set_experience). All must pass to publish.",
      inputSchema: { app_id: z.string() },
      annotations: { readOnlyHint: true },
    },
    async ({ app_id }) => {
      const app = await ownApp(app_id);
      if (!app) return fail(`No app with id '${app_id}'`);
      const r = await readiness(app);
      return json({ ready: r.access.every((a) => a.granted) && r.lint.passed && r.structure.passed, ...r });
    },
  );

  server.registerTool(
    "preview_app",
    {
      title: "Preview an app experience",
      description: "Developer: render one of your app experiences with full product details and flag products it can't show.",
      inputSchema: { app_id: z.string() },
      annotations: { readOnlyHint: true },
    },
    async ({ app_id }) => {
      const app = await ownApp(app_id);
      return app ? json(await resolveApp(store, app)) : fail(`No app with id '${app_id}'`);
    },
  );

  server.registerTool(
    "request_product_access",
    {
      title: "Ask to build on a product",
      description:
        "Developer: ask a product's innovator to let one of your apps go live with it. Open products need no request; approval products go to the innovator's inbox; private products need an invitation. For an app in production the product must already be covered by a signed program agreement with each licence provider sponsoring it (propose_app_agreement), or be on the app already.",
      inputSchema: { app_id: z.string(), product_id: z.string(), note: z.string().default("").describe("What you're building and why") },
    },
    async ({ app_id, product_id, note }) => {
      const app = await ownApp(app_id);
      if (!app) return fail(`No app with id '${app_id}'`);
      const record = await store.getProduct(product_id);
      if (record?.status !== "published") return fail(`No published product '${product_id}'`);
      const access = await accessStatus(store, user, record, app.id);
      if (access.granted) return json({ product_id, granted: true, via: access.via, note: "No request needed" });
      if (record.access_mode === "private") return fail(`'${product_id}' is private; its innovator has to invite you`);
      if (access.via === "pending") return fail(`A request for '${product_id}' is already waiting (${access.request_id})`);
      const uncovered = app.product_ids.includes(product_id) ? null : await needsAgreement(app, [product_id]);
      if (uncovered) return fail(uncovered);
      if (!app.product_ids.includes(product_id)) await store.saveApp({ ...app, product_ids: [...app.product_ids, product_id] });
      return json(
        await store.createRequest({ kind: "product_access", product_id, app_id: app.id, campaign_id: null, requester_id: user.id, status: "pending", note }),
      );
    },
  );

  server.registerTool(
    "list_my_requests",
    {
      title: "My requests",
      description: "Developer: your access and campaign-launch requests and what innovators decided.",
      inputSchema: { status: z.enum(["pending", "approved", "rejected", "revoked"]).optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ status }) => json((await store.requestsBy(user.id)).filter((r) => !status || r.status === status)),
  );

  server.registerTool(
    "publish_app",
    {
      title: "Publish an app experience",
      description:
        "Developer: make one of your app experiences visible to everyone via list_apps. Only an app in Production (promote_app): publishing reaches real customers. You need access to every product and the experience must meet each product's build terms (see check_experience).",
      inputSchema: { app_id: z.string() },
    },
    async ({ app_id }) => {
      const app = await ownApp(app_id);
      if (!app) return fail(`No app with id '${app_id}'`);
      // Publishing reaches real customers: production apps only.
      if (!(await isProduction(store.db, app.id))) return fail(NOT_PRODUCTION);
      const r = await readiness(app);
      const blocked = r.access.filter((a) => !a.granted);
      if (blocked.length || !r.lint.passed || !r.structure.passed) {
        return {
          ...json({
            error: "Cannot publish yet",
            access_needed: blocked.map((b) => ({ product_id: b.product_id, status: b.status })),
            failed_checks: [...r.lint.checks, ...r.structure.checks].filter((c) => c.status === "fail"),
          }),
          isError: true,
        };
      }
      const published = await store.saveApp({ ...app, status: "published" });
      await ensureRelease(store, published, user.id);
      return json(published);
    },
  );

  // Runtime layer: API keys, webhooks, sandbox, releases, metrics.
  registerRuntimeTools(server, store, user, readiness);
}

function registerInnovatorTools(server: McpServer, store: Store, user: User, desk: DeskService | null = null) {
  const ownProduct = async (id: string) => {
    const record = await store.getProduct(id);
    return record && record.owner_id === user.id ? record : undefined;
  };
  // Admins keep Mynt's reference catalogue (products with no owner): after set_product_definition they
  // test and publish its new version, as an innovator does for their own products.
  const publishableProduct = async (id: string) => {
    const record = await store.getProduct(id);
    return record && (record.owner_id === user.id || (record.owner_id === null && user.roles.includes("admin"))) ? record : undefined;
  };

  server.registerTool(
    "create_product",
    {
      title: "Create a financial product",
      description:
        "Innovator: create a draft financial product. action says what your firm does with it: issuance (you are the issuer), sale (you distribute another issuer's products, e.g. as a mutual fund distributor) or repackaging (you bundle others' products, e.g. a model portfolio); for sale and repackaging name the underlying products. Publishing needs a verified licence covering that action: your firm's, or, for a composed product, a licence provider's that sponsors a component (request_sponsorship). Run test_product, then publish_product.",
      inputSchema: {
        id: z.string().regex(/^[a-z0-9]+(-[a-z0-9]+)*$/, "Use a lowercase slug like 'green-fd'"),
        ...productFields,
        action: z.enum(PRODUCT_ROLES).default("issuance"),
        underlying_product_ids: z.array(z.string()).default([]).describe("For sale or repackaging: the published products this builds on"),
      },
    },
    async ({ action, underlying_product_ids, ...product }) => {
      if (action !== "issuance" && underlying_product_ids.length === 0) return fail(`A ${action} product must name its underlying_product_ids`);
      try {
        return json(await store.insertDraft(user.id, product, { entity_id: user.entity_id, action, underlying_product_ids }));
      } catch (e) {
        if (e instanceof DuplicateError) return fail(e.message);
        throw e;
      }
    },
  );

  server.registerTool(
    "update_product",
    {
      title: "Update a draft financial product",
      description: "Innovator: edit one of your draft or unpublished products. Only fields you pass are changed; you must re-test before publishing.",
      inputSchema: {
        id: z.string(),
        ...Object.fromEntries(Object.entries(productFields).map(([k, v]) => [k, v.optional()])),
      } as { id: z.ZodString } & { [K in keyof typeof productFields]: z.ZodOptional<(typeof productFields)[K]> },
    },
    async ({ id, ...changes }) => {
      const record = await ownProduct(id);
      if (!record) return fail(`No product of yours with id '${id}'`);
      if (record.status === "published") return fail("The product is live; draft its next version with create_product_version");
      const defined = Object.fromEntries(Object.entries(changes).filter(([, v]) => v !== undefined));
      return json(await store.saveProduct({ ...record.product, ...defined } as FinancialProduct, "draft"));
    },
  );

  server.registerTool(
    "set_product_composition",
    {
      title: "Set a product's composition",
      description:
        "Innovator: what your product is made of, and who stands behind it. Each component is a primitive (the line: credit, payments, account_operations, …) with an action, in a country, provided by your firm (by: self, optionally naming the licence), by an external party on your firm's roster (by: party), or by a licence provider sponsoring it under its licences (by: sponsor, its firm id; then request_sponsorship). Example: a recurring deposit = payments sale (by a partner bank on your roster) + account_operations issuance (by you). parties binds roster parties to components: the stakeholders each licence you provide under mandates must be bound. Collateral, segment and purpose are business context, not components. On a published product this edits the working copy; it goes live with the next published version.",
      inputSchema: {
        product_id: z.string(),
        components: z.array(ComponentSchema).min(1).max(20),
        parties: z.array(PartyBindingSchema).max(100).default([]),
      },
    },
    async ({ product_id, components, parties }) => {
      const record = await ownProduct(product_id);
      if (!record) return fail(`No product of yours with id '${product_id}'`);
      const errors = await validateComposition(store, record, components, parties);
      if (errors.length) return { ...json({ error: "The composition can't be saved", errors }), isError: true };
      await store.setComposition(product_id, components, parties);
      await store.audit(user.id, "set_product_composition", product_id, { components: components.length, parties: parties.length });
      await rederiveProduct(store, product_id);
      return json(await productRegime(store, { ...record, components, parties }));
    },
  );

  server.registerTool(
    "test_product",
    {
      title: "Test a financial product",
      description:
        "Innovator: run disclosure, consistency and misleading-claim checks on one of your products (admins: also Mynt's reference products). A passing report is required to publish.",
      inputSchema: { id: z.string() },
    },
    async ({ id }) => {
      const record = await publishableProduct(id);
      if (!record) return fail(`No product of yours with id '${id}'`);
      // A pending draft version is what gets tested; otherwise the product itself.
      const draft = await store.draftVersion(id);
      const data = draft?.data ?? record.product;
      const report = runProductTests(data, await store.referenceData());
      if (draft) await store.saveDraftVersionTest(id, report);
      else await store.saveTestReport(id, report);
      const regime = record.components.length ? await productRegime(store, record) : null;
      const blocking = regime ? blockingComponents(regime, data.region) : [];
      // Advisory here; publish_product enforces it. A composed product needs its firm's own licences only for the
      // components it provides itself: one whose every component a licence provider sponsors (or a partner
      // provides) needs none, so it isn't warned about a licence it needn't hold.
      const held = await coveringLicenses(store, user.entity_id, data.region, data.category, record.action);
      const rows = regime?.regions.flatMap((r) => r.components) ?? [];
      const providedByOthers = rows.length > 0 && rows.every((c) => c.provider?.by === "sponsor" || c.provider?.by === "party");
      const coveredBy = (c: (typeof rows)[number]) => {
        const where = c.jurisdictions?.filter((j) => j.coverage.status === "covered").map((j) => j.jurisdiction) ?? (c.coverage.status === "covered" ? [c.country] : []);
        return c.sponsor ? `${c.sponsor.name} sponsors '${c.key}'${where.length ? ` in ${where.join(", ")}` : ""}` : `a partner on your roster provides '${c.key}'`;
      };
      const licence = held.length
        ? { name: "licence_held", status: "pass", message: `Your entity holds ${held.map((h) => `${h.license_id} (${h.regulator_id}, ${h.registration_number})`).join(", ")}` }
        : providedByOthers && !blocking.length
          ? { name: "licence_held", status: "pass", message: `Your firm needn't hold a licence: it provides no component itself; ${rows.map(coveredBy).join("; ")}` }
          : providedByOthers
            ? {
                name: "licence_held",
                status: "warn",
                message: "Your firm needn't hold a licence (it provides no component itself), but not every component is covered yet: see composition_coverage (a sponsorship to request or approve, or a partner's licence)",
              }
            : {
                name: "licence_held",
                status: "warn",
                message: user.entity_id
                  ? `Your entity holds no verified licence for ${record.action} of '${data.category}' in ${data.region}; register one with register_license, or have a licence provider sponsor the components (request_sponsorship)`
                  : "You don't belong to an entity yet; create one with create_entity, then register its licences",
              };
      // The product's composition, if it has one: every component covered by a licence (its firm's or a partner's).
      const composition: { name: string; status: "pass" | "warn" | "fail"; message: string }[] = [];
      if (regime) {
        const gaps = partnerGaps(regime);
        composition.push(
          blocking.length
            ? { name: "composition_coverage", status: "fail", message: `Not ready: ${blocking.map((b) => `${b.key} (${b.primitive} ${b.action}, ${b.region}): ${b.reason}`).join("; ")}` }
            : gaps.length
              ? { name: "composition_coverage", status: "warn", message: `Covered; partners' rosters don't fill every stakeholder their licence mandates: ${gaps.map((g) => g.key).join(", ")}` }
              : { name: "composition_coverage", status: "pass", message: `Every component is covered and its stakeholders bound (${regime.regions.map((r) => r.region).join(", ")})` },
        );
      } else composition.push({ name: "composition_coverage", status: "warn", message: "No composition yet: set_product_composition lists the regulated primitives the product is made of" });
      // Advisory too: the latest feasibility analysis of the current term sheet, when the desk is on.
      const feasibility = desk ? [await feasibilityCheck(desk, id)] : [];
      const result = { ...report, checks: [...report.checks, licence, ...composition, ...feasibility] };
      return json(draft ? { version: draft.version, ...result } : result);
    },
  );

  server.registerTool(
    "publish_product",
    {
      title: "Publish a financial product",
      description:
        "Innovator: list one of your tested products in the public catalog so consumers and developers can use it (admins: also publish the next version of a Mynt reference product after set_product_definition).",
      inputSchema: { id: z.string() },
    },
    async ({ id }) => {
      const record = await publishableProduct(id);
      if (!record) return fail(`No product of yours with id '${id}'`);
      // Promotion to production (product-stages.ts), straight from an idea too: production's checks include
      // staging's. A pending draft version goes live in place of the current one; otherwise the product itself.
      const draft = await store.draftVersion(id);
      if (!draft && record.status === "published") return fail("Product is already published; draft a new version with create_product_version");
      if (record.archived_at) return fail("The product is archived; unarchive it first (unarchive_product)");
      const gate = await publishGate(store, user, record);
      if (gate.refusal) return gate.refusal.errors ? { ...json(gate.refusal), isError: true } : fail(gate.refusal.error);
      const { live, drifted } = await promoteToProduction(store, user, record, gate, "publish_product");
      return json({
        ...live,
        licensed_under: gate.held.map((h) => ({ regulator: h.regulator_id, license: h.license_id, registration_number: h.registration_number })),
        ...(drifted.length ? { drifted_products: drifted } : {}),
      });
    },
  );

  server.registerTool(
    "unpublish_product",
    {
      title: "Unpublish a financial product",
      description:
        "Innovator: remove one of your products from the catalog (admins: also Mynt's reference products). Existing enrollments are kept; no new ones can be made.",
      inputSchema: { id: z.string() },
      annotations: { destructiveHint: true },
    },
    async ({ id }) => {
      // The same rule as publishing: the owner, or an admin for a reference product with no owner.
      const record = await publishableProduct(id);
      if (!record) return fail(`No product of yours with id '${id}'`);
      if (record.status !== "published") return fail("Product is not published");
      const unpublished = await store.setProductStatus(id, "unpublished");
      await rederiveProduct(store, id);
      await emitProductEvent(store, id, "product.unpublished");
      // Products built on this one pause their sales (drift).
      const drifted = await driftDependents(store, id);
      return json(drifted.length ? { ...unpublished, drifted_products: drifted } : unpublished);
    },
  );

  // Idea → staging → production, as apps move (product-stages.ts).
  registerProductStageTools(server, store, user, publishableProduct);

  server.registerTool(
    "list_my_products",
    {
      title: "List my financial products",
      description:
        "Innovator: list the products you created with their status, stage (idea, staging or production, as apps have: promote_product, demote_product) and latest test result. Archived products (archive_product) are left out unless include_archived is true; then each one is flagged archived, with archived_at.",
      inputSchema: { include_archived: z.boolean().default(false).describe("Also list your archived products, flagged archived") },
      annotations: { readOnlyHint: true },
    },
    async ({ include_archived }) =>
      json(
        await Promise.all(
          (await store.productsByOwner(user.id)).filter((r) => include_archived || !r.archived_at).map(async (r) => ({
            ...r.product,
            status: r.status,
            stage: productStage(r),
            ...(r.archived_at ? { archived: true, archived_at: r.archived_at } : {}),
            version: r.version,
            draft_version: (await store.draftVersion(r.product.id))?.version ?? null,
            last_test_passed: r.last_test?.passed ?? null,
            published_at: r.published_at,
          })),
        ),
      ),
  );
}
