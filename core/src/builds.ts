import { offeringOfService, serviceTypeContract } from "./services.js";
import { serviceType } from "./vendors.js";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { operationalSetting } from "./platform-settings.js";
import type { AgentMeter } from "./agent-meter.js";
import type { AgentRun } from "./agent-proxy.js";
import { serialLoop } from "./worker.js";
import { UsageMeter, usageSampleMs } from "./usage-meter.js";
import { AGENT_DIR, agentState, launchAgent, workspaceCwd, workspaceFiles, type AgentBackend } from "./agent-host.js";
import { CLAUDE_CODE_VERSION, type AgentState } from "./agent-runner.js";
import { StreamState, type ActivityEntry } from "./activity.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { accessStatus, productEntity } from "./access.js";
import type { SandboxHost } from "./sandbox-host.js";
import { BOX_OUTPUT_LIMIT, BOX_TIMEOUT_MAX, boxOutput, EDITOR_CONFIG, EDITOR_PORT, editorCommand, editorConfig, redact, shellQuote } from "./boxes.js";
import { inTransaction, type Db } from "./db.js";
import type { RepoAccess } from "./github.js";
import { isManagedRepository, refuseManagedRepository, type GitRepoHost } from "./git-host.js";
import { APPROVED, PENDING, REJECTED, approvalColumns, connectionApproval, reapprovalOnConflict, requireApproved } from "./repo-approvals.js";
import { GoogleServiceAccount } from "./google-auth.js";
import { generateSdk, SDK_LANGUAGES, type SdkProduct } from "./sdk.js";
import { VERIFY_APP, VERIFY_AUDIT_SRC, VERIFY_DIR, VERIFY_RELEASE_DIR, VERIFY_SCRIPT, VERIFY_TOOLS } from "./verify-script.js";
import { PIPELINE_EVIDENCE_PATH, storedPipelineEvidence, writePipelineEvidence, type PipelineRelease } from "./pipeline-evidence.js";
import { BUILD_RELEASES_DDL, collectImages, finaliseRelease, getRelease, recordImages, recordToolCheck, releaseProblem, releaseView, signRelease, storedKey, storeRelease, verifyRelease, type BuildRelease, type ImagesReport } from "./build-releases.js";
import { imageKeepDays, imageMaxBytes, imageStoreFromEnv, type ImageStore } from "./image-store.js";
import { MYNT_VERSION, RELEASE_KEY_JSON_PATH, RELEASE_KEY_PATH, releaseKey, SLSA_BUILD_LEVEL, SLSA_BUILD_LEVEL_3_MISSING, type ReleaseCheck } from "./release.js";
import type { ConfidentialHost } from "./confidential/host.js";
import { BUILD_SOURCES_DDL, KEPT_SOURCE_DAYS, keepSource, keptSource, restoreSource } from "./build-sources.js";
import { SOLANA_TOOLCHAIN, SOLANA_TOOLCHAIN_SCRIPT, SOLANA_VERIFY_SCRIPT, toolchainRecord, type ToolchainRecord } from "./solana/toolchain.js";
import { loadCrateAllowlist } from "./solana/vuln-db.js";
import { SOLANA_ENV_WIPE_COMMAND, SolanaBuildEnv, ENV_FILES, type SolanaEnvSnapshot } from "./build-env.js";
import { productStage, type ProductRecord, type Store, type User } from "./store.js";
import { isProduction } from "./promotion-schema.js";

// What a build of an app gets: products in production, and in a sandbox build (an app not in production) those in
// staging too (product-stages.ts).
// An archived product (archive_product) is in no build.
const buildableIn = (record: ProductRecord, sandbox: boolean) =>
  !record.archived_at && (record.status === "published" || (sandbox && productStage(record) === "staging"));
import { canSeeBuild, memberApp } from "./workspaces.js";
import { checkRepoOwnership, type OwnershipCheck } from "./repo-ownership.js";
import type { LinkedAccountsService } from "./linked-accounts.js";
import { defaultGraceMs, failureMessage, GraceTracker } from "./transient.js";
import { requireAppKind } from "./app-kinds.js";
export { isQuotaExhausted, isTransient, QUOTA_MESSAGE, QUOTA_PATTERN } from "./transient.js";

// Coding-agent builds: a developer asks Mynt to build or ship one of their experiences; Mynt runs a coding
// agent (Claude Code, run by Mynt itself) in a sandbox that writes the code, passes a Maxwell security audit and a production-
// readiness checklist, deploys a preview and opens a pull request. Developers track every step.

export const BUILD_STATUSES = [
  "queued",
  "provisioning",
  "coding",
  "auditing",
  "checking",
  "previewing",
  "pushing",
  "verifying",
  "succeeded",
  "blocked",
  "failed",
  "stopped",
  "over_budget",
] as const;
export type BuildStatus = (typeof BUILD_STATUSES)[number];
const TERMINAL: BuildStatus[] = ["succeeded", "blocked", "failed", "stopped", "over_budget"];
const AGENT_PHASES: BuildStatus[] = ["coding", "auditing", "checking", "previewing", "pushing"];

// Session builds: how long one waits idle for the developer's next message before it finishes on its own, and the
// message that finishes it (sent by finish_build, or by the runner when idle). Finishing ships the work the usual
// way, so nothing is lost: Mynt then verifies it exactly as any build.
export const SESSION_IDLE_MS = 15 * 60 * 1000;
// Mynt finishes a session itself this long before its sandbox's time limit, or once it has spent this share of its
// cap, so the work is shipped rather than lost when the sandbox ends or the build goes over budget.
export const SESSION_TTL_MARGIN_S = 30 * 60;
// The cap auto-finish leaves room for the finish turn itself (review, checks, preview, push): it starts at 70% of the
// cap, or earlier when the cap is small, so at least SESSION_FINISH_RESERVE_USD is left. The reserve is an estimate
// of one finish turn, not a measured figure.
export const SESSION_CAP_SHARE = 0.7;
export const SESSION_FINISH_RESERVE_USD = 2;
// Below this much left of a month's build budget (the developer's or the workspace's), no build starts.
export const MIN_BUILD_BUDGET_USD = 0.5;
export const sessionCapThreshold = (cap: number) => Math.max(0, Math.min(SESSION_CAP_SHARE * cap, cap - SESSION_FINISH_RESERVE_USD));
const sessionIdleMs = (v: string | undefined) => {
  const n = Number(v);
  return v !== undefined && Number.isFinite(n) && n >= 60_000 && n <= 24 * 3600 * 1000 ? n : SESSION_IDLE_MS;
};
export const SESSION_FINISH_PROMPT =
  "Finish the session now: the developer is shipping, or the session has been idle too long. Follow steps 2 to 6 of CLAUDE.md (security self-review, production readiness, preview, push, job/result.json) on the work so far, then stop.";

export type { AgentBackend };

// Vertex AI when a Google service account is configured, else the Anthropic API when there's a key.
function agentBackendFromEnv(env: NodeJS.ProcessEnv): AgentBackend | null {
  const google = GoogleServiceAccount.fromEnv(env);
  if (google) {
    const projectId = env.VERTEX_PROJECT_ID || google.projectId;
    if (!projectId) throw new Error("Set VERTEX_PROJECT_ID: the service account key doesn't name a project");
    return { kind: "vertex", projectId, region: env.VERTEX_REGION || "global", auth: google };
  }
  return env.ANTHROPIC_API_KEY ? { kind: "anthropic", apiKey: env.ANTHROPIC_API_KEY } : null;
}

export interface BuildConfig {
  capUsd: number; // per build
  monthlyCapUsd: number; // per developer per calendar month
  // Per workspace per calendar month, across all its apps' builds whoever started them (BUILD_WORKSPACE_MONTHLY_CAP_USD;
  // unset: no workspace cap, only each developer's). Both apply.
  workspaceMonthlyCapUsd?: number | null;
  agentBackend: AgentBackend | null; // used only by Mynt's agent proxy; never sent to a sandbox
  model: string;
  sandboxType: string;
  ttlSeconds: number;
  maxwellRepo: string;
  // The commit of Maxwell the audit runs on ("" for its default branch): a known-good one, so a broken tip of the
  // tool can't block every build.
  maxwellCommit?: string;
  publicUrl: string;
  // Mynt's independent audit: its own model, budget (paid by Mynt, outside the developer's cap), time limit and
  // the Maxwell workflows it runs.
  // `mode`: "none" ships on Mynt's own checks (tests, types, secrets, static scan, dependencies, SBOM,
  // disclosures); "maxwell" adds the agent-run Maxwell audit as a further gate.
  audit: { mode: "none" | "maxwell"; model: string; capUsd: number; minutes: number; workflows: string[] };
  // Boot Solana sandboxes from a pre-built, hash-checked snapshot where the host can take one (build-env.ts).
  solanaSnapshot?: boolean;
  solanaSnapshotMaxAgeDays?: number; // rebuilt once older (SOLANA_BUILD_SNAPSHOT_MAX_AGE_DAYS, default 7)
  // A session build finishes on its own after this long idle (BUILD_SESSION_IDLE_MS, default 15 minutes).
  sessionIdleMs?: number;
}

// Each developer's build budget per calendar month (BUILD_MONTHLY_CAP_USD, default 100).
export const monthlyBuildCapUsd = (env = process.env) => Number(operationalSetting("BUILD_MONTHLY_CAP_USD", env) ?? 100);

// Each workspace's build budget per calendar month (BUILD_WORKSPACE_MONTHLY_CAP_USD); null when unset or not positive.
export const workspaceBuildCapUsd = (env = process.env) => {
  const n = Number(env.BUILD_WORKSPACE_MONTHLY_CAP_USD ?? "");
  return env.BUILD_WORKSPACE_MONTHLY_CAP_USD && Number.isFinite(n) && n > 0 ? n : null;
};

// The Maxwell commit the audit runs on unless BUILD_MAXWELL_COMMIT says otherwise: the last one whose own checks
// (`npm run validate`) pass. The merge after it (2026-11-19) left the default branch failing them: files outside its
// layout, a workflow script that doesn't parse, schema lint.
export const MAXWELL_COMMIT = "d1c155b7c2ebe9425214d991e3d42c6407612b06";

// The caps and the audit's settings are operational settings (platform-settings.ts): read each time they're used, so
// an admin's change applies to the next build without a restart. The environment still wins where it sets them.
export function buildConfigFromEnv(env = process.env): BuildConfig {
  const setting = (key: string) => operationalSetting(key, env);
  return {
    get capUsd() {
      return Number(setting("BUILD_CAP_USD") ?? 10);
    },
    get monthlyCapUsd() {
      return monthlyBuildCapUsd(env);
    },
    workspaceMonthlyCapUsd: workspaceBuildCapUsd(env),
    agentBackend: agentBackendFromEnv(env),
    model: env.BUILD_AGENT_MODEL ?? "claude-opus-5-5",
    sandboxType: env.BUILD_SANDBOX_TYPE ?? "default",
    ttlSeconds: Number(env.BUILD_SANDBOX_TTL_SECONDS ?? 4 * 3600),
    maxwellRepo: env.BUILD_MAXWELL_REPO ?? "https://github.com/OnFinance/Maxwell",
    maxwellCommit: env.BUILD_MAXWELL_COMMIT ?? MAXWELL_COMMIT,
    publicUrl: (env.PUBLIC_URL ?? "").replace(/\/+$/, ""),
    audit: {
      get mode() {
        return setting("BUILD_AUDIT") === "maxwell" ? ("maxwell" as const) : ("none" as const);
      },
      get model() {
        return setting("BUILD_AUDIT_MODEL") ?? "claude-sonnet-5-5";
      },
      get capUsd() {
        return Number(setting("BUILD_AUDIT_CAP_USD") ?? 5);
      },
      get minutes() {
        return Number(setting("BUILD_AUDIT_MINUTES") ?? 20);
      },
      get workflows() {
        return (setting("BUILD_AUDIT_WORKFLOWS") ?? "probe-cicd-env").split(",").map((w) => w.trim()).filter(Boolean);
      },
    },
    solanaSnapshot: env.SOLANA_BUILD_SNAPSHOT !== "off",
    solanaSnapshotMaxAgeDays: Number(env.SOLANA_BUILD_SNAPSHOT_MAX_AGE_DAYS ?? 7),
    sessionIdleMs: sessionIdleMs(env.BUILD_SESSION_IDLE_MS),
  };
}

export interface Build {
  id: string;
  developer_id: string;
  app_id: string | null;
  goal: string;
  kind: string | null; // the app kind it starts from (app-kinds.ts), if any
  repository: string | null;
  status: BuildStatus;
  phase_message: string | null;
  sandbox_id: string | null;
  sandbox_key_id: string | null; // the app's Mynt sandbox key this build uses
  verify_sandbox_id: string | null; // the clean sandbox Mynt verifies the build in
  // "images" and "storing" only on a Mynt that keeps images (an image store is set up): the images are built once,
  // before the checks, and Mynt stores them itself.
  verify_step: "provisioning" | "solana_build" | "images" | "storing" | "checks" | "audit" | null;
  verify_process_id: number | null;
  verify_prompt_id: string | null; // the auditor's runner process in the verify sandbox
  audit_started_at: string | null;
  // Mynt's record of the audit in progress (see AuditState); null before it starts.
  audit_state: AuditState | null;
  source_sha256: string | null;
  source_url: string | null; // signed, short-lived; never shown to users
  agent_report: unknown; // the coding agent's own report: advisory only
  prompt_id: string | null; // the coding agent's runner process in the build sandbox
  preview_url: string | null;
  live_preview_url: string | null; // the app's dev server while the agents code (a private link)
  pr_url: string | null;
  branch: string | null;
  commit_sha: string | null;
  maxwell: unknown;
  readiness: unknown;
  cost_usd: number;
  cap_usd: number;
  // What cost_usd is made of, recorded with it (null until Mynt first measured it): the coding agents' model spend
  // and the build's sandboxes' machine time. Mynt's audit is Mynt's own spend, outside the cap.
  agent_cost_usd: number | null;
  sandbox_cost_usd: number | null;
  audit_cost_usd: number | null;
  error: string | null;
  // What to do about an ended build that didn't ship, in words the developer (or an admin) can act on.
  next_step: string | null;
  // A sandbox reopened on the build's branch after the build ended, for the developer to keep working in.
  box_sandbox_id: string | null;
  box_until: string | null;
  solana: boolean; // the sandbox gets the Solana toolchain, and the app may hold Anchor programs
  solana_check: unknown; // Mynt's own solana_build check, recorded when its Solana build ended
  // The pre-built environment each of the build's sandboxes booted from, if any (build-env.ts).
  solana_env: { build?: SolanaEnvSnapshot; verify?: SolanaEnvSnapshot } | null;
  solana_toolchain: ToolchainRecord | null; // the exact toolchain Mynt's verification built the programs with
  activity_offset: number; // bytes of the agent's stream-json log Mynt has read into build_activity
  created_at: string;
  updated_at: string;
  finished_at: string | null;
  // "once": the agent builds and ships in one go. "session": it stays open between the developer's messages until
  // finish_build (or SESSION_IDLE_MS idle), then ships.
  mode: "once" | "session";
  finish_requested_at: string | null;
  finish_reason: string | null; // "developer", "idle", "ttl" or "cap"
  finish_delivered_at: string | null; // when the finish item reached the agent's inbox (or the runner started it)
  sandbox_started_at: string | null; // when Mynt asked for the build's sandbox: its time limit counts from here
  // continue_from: the earlier build whose pushed branch this one starts from.
  continued_from: string | null;
  base_branch: string | null;
  base_commit: string | null;
  // Shipped from an app's workspace (app-workspaces.ts): the conversation it shipped from. Its sandbox is the app's
  // long-running workspace, which outlives the build: the build never stops it, and its machine time is the
  // workspace's (metered there), not the build's.
  workspace_conversation_id: string | null;
}

// What builds need of app workspaces (app-workspaces.ts): their turns' proxy tokens, and what they've spent this month.
export interface BuildWorkspaceHooks {
  agentRun(token: string): Promise<AgentRun | null>;
  monthSpend(developerId: string): Promise<number>;
  workspaceMonthSpend(workspaceId: string): Promise<number>;
}

// Apps' repositories and the managed repositories' names (exported so other services' tests build the same tables).
export const APP_REPOSITORIES_DDL = `
  -- Each app's repository: the private one Mynt created for it (managed), or the developer's own they chose.
  CREATE TABLE IF NOT EXISTS financial_products.app_repositories (
    app_id uuid PRIMARY KEY REFERENCES financial_products.apps(id),
    repository text NOT NULL,
    managed boolean NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
  );
  -- The managed repository Mynt created for the app, kept when the app moves to the developer's own: it stays one of
  -- Mynt's (never connectable by name), and the developer can still clone it or switch back to it.
  ALTER TABLE financial_products.app_repositories ADD COLUMN IF NOT EXISTS managed_repository text;
  -- Every name Mynt created a managed repository under: only the name, kept after its app is removed, so the
  -- repository (still on the host, its old name perhaps redirected) is never connectable by name.
  CREATE TABLE IF NOT EXISTS financial_products.managed_repository_names (
    repository text PRIMARY KEY,
    created_at timestamptz NOT NULL DEFAULT now()
  );
`;

const TABLES = `
  CREATE TABLE IF NOT EXISTS financial_products.build_runs (
    id uuid PRIMARY KEY,
    developer_id uuid NOT NULL REFERENCES financial_products.users(id),
    app_id uuid REFERENCES financial_products.apps(id),
    goal text NOT NULL,
    repository text,
    status text NOT NULL,
    phase_message text,
    sandbox_id text,
    prompt_id text,
    preview_url text,
    pr_url text,
    branch text,
    commit_sha text,
    maxwell jsonb,
    readiness jsonb,
    cost_usd numeric NOT NULL DEFAULT 0,
    cap_usd numeric NOT NULL,
    error text,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz
  );
  CREATE INDEX IF NOT EXISTS build_runs_developer_idx ON financial_products.build_runs (developer_id, created_at DESC);
  -- A workspace's build spend over a range of periods (get_workspace_pnl).
  CREATE INDEX IF NOT EXISTS build_runs_app_created_idx ON financial_products.build_runs (app_id, created_at);
  ALTER TABLE financial_products.build_runs ADD COLUMN IF NOT EXISTS sandbox_key_id text;
  ALTER TABLE financial_products.build_runs ADD COLUMN IF NOT EXISTS box_sandbox_id text;
  ALTER TABLE financial_products.build_runs ADD COLUMN IF NOT EXISTS box_until timestamptz;
  ALTER TABLE financial_products.build_runs ADD COLUMN IF NOT EXISTS verify_sandbox_id text;
  ALTER TABLE financial_products.build_runs ADD COLUMN IF NOT EXISTS verify_step text;
  ALTER TABLE financial_products.build_runs ADD COLUMN IF NOT EXISTS verify_process_id integer;
  ALTER TABLE financial_products.build_runs ADD COLUMN IF NOT EXISTS verify_prompt_id text;
  ALTER TABLE financial_products.build_runs ADD COLUMN IF NOT EXISTS source_sha256 text;
  ALTER TABLE financial_products.build_runs ADD COLUMN IF NOT EXISTS source_url text;
  ALTER TABLE financial_products.build_runs ADD COLUMN IF NOT EXISTS agent_report jsonb;
  -- sha256 of the token the build's agent uses with Mynt's agent proxy; cleared when the build ends.
  ALTER TABLE financial_products.build_runs ADD COLUMN IF NOT EXISTS agent_token_hash text;
  -- The auditor's own token: a separate meter key, budget and model; cleared when the build ends.
  ALTER TABLE financial_products.build_runs ADD COLUMN IF NOT EXISTS audit_token_hash text;
  ALTER TABLE financial_products.build_runs ADD COLUMN IF NOT EXISTS audit_started_at timestamptz;
  ALTER TABLE financial_products.build_runs ADD COLUMN IF NOT EXISTS solana boolean NOT NULL DEFAULT false;
  ALTER TABLE financial_products.build_runs ADD COLUMN IF NOT EXISTS solana_check jsonb;
  ALTER TABLE financial_products.build_runs ADD COLUMN IF NOT EXISTS solana_env jsonb;
  ALTER TABLE financial_products.build_runs ADD COLUMN IF NOT EXISTS solana_toolchain jsonb;
  ALTER TABLE financial_products.build_runs ADD COLUMN IF NOT EXISTS live_preview_url text;
  ALTER TABLE financial_products.build_runs ADD COLUMN IF NOT EXISTS mode text NOT NULL DEFAULT 'once';
  ALTER TABLE financial_products.build_runs ADD COLUMN IF NOT EXISTS finish_requested_at timestamptz;
  ALTER TABLE financial_products.build_runs ADD COLUMN IF NOT EXISTS finish_reason text;
  ALTER TABLE financial_products.build_runs ADD COLUMN IF NOT EXISTS finish_delivered_at timestamptz;
  ALTER TABLE financial_products.build_runs ADD COLUMN IF NOT EXISTS sandbox_started_at timestamptz;
  ALTER TABLE financial_products.build_runs ADD COLUMN IF NOT EXISTS continued_from uuid;
  ALTER TABLE financial_products.build_runs ADD COLUMN IF NOT EXISTS base_branch text;
  ALTER TABLE financial_products.build_runs ADD COLUMN IF NOT EXISTS base_commit text;
  ALTER TABLE financial_products.build_runs ADD COLUMN IF NOT EXISTS activity_offset bigint NOT NULL DEFAULT 0;
  -- The app kind the build starts from (workspaces/coding-build/templates/kinds/<kind>.json), if any.
  ALTER TABLE financial_products.build_runs ADD COLUMN IF NOT EXISTS kind text;
  -- The parts of cost_usd as last measured (coding agents' model spend, sandboxes' machine time) and Mynt's audit
  -- spend (outside the cap); null for builds measured before these were kept.
  ALTER TABLE financial_products.build_runs ADD COLUMN IF NOT EXISTS agent_cost_usd numeric;
  ALTER TABLE financial_products.build_runs ADD COLUMN IF NOT EXISTS sandbox_cost_usd numeric;
  ALTER TABLE financial_products.build_runs ADD COLUMN IF NOT EXISTS audit_cost_usd numeric;
  -- Mynt's record of the audit in progress: its attempt, when it started, the hash of the auditor's copy of the
  -- source, and the sandboxes' machine cost when it started (the cap counts machine time only up to then).
  ALTER TABLE financial_products.build_runs ADD COLUMN IF NOT EXISTS audit_state jsonb;
  -- What to do about an ended build that didn't ship (shown with its error).
  ALTER TABLE financial_products.build_runs ADD COLUMN IF NOT EXISTS next_step text;
  -- What produced each check (tool, version, command, bar, when), kept when the checks ended: with readiness, the
  -- build's pipeline record can be written again later, for its production code review (pipeline-evidence.ts).
  ALTER TABLE financial_products.build_runs ADD COLUMN IF NOT EXISTS pipeline_runs jsonb;
  -- A build shipped from an app's workspace: the conversation it shipped from (its sandbox is the workspace's).
  ALTER TABLE financial_products.build_runs ADD COLUMN IF NOT EXISTS workspace_conversation_id uuid;
  CREATE TABLE IF NOT EXISTS financial_products.build_events (
    id uuid PRIMARY KEY,
    build_id uuid NOT NULL REFERENCES financial_products.build_runs(id),
    at timestamptz NOT NULL DEFAULT now(),
    phase text NOT NULL,
    message text NOT NULL,
    data jsonb NOT NULL DEFAULT '{}'
  );
  CREATE INDEX IF NOT EXISTS build_events_build_idx ON financial_products.build_events (build_id, at);
${BUILD_SOURCES_DDL}
${BUILD_RELEASES_DDL}
${APP_REPOSITORIES_DDL}
  -- The coding agent's activity (its messages, commands and edits), summarised by Mynt as the build runs and kept
  -- after the sandbox goes. seq orders it within the build and is the cursor developers page with.
  CREATE TABLE IF NOT EXISTS financial_products.build_activity (
    build_id uuid NOT NULL REFERENCES financial_products.build_runs(id),
    seq integer NOT NULL,
    at timestamptz NOT NULL DEFAULT now(),
    type text NOT NULL,
    summary text NOT NULL,
    PRIMARY KEY (build_id, seq)
  );
  -- Ties a message's streamed text (text_delta entries) to the message: the build's API message id and block index.
  ALTER TABLE financial_products.build_activity ADD COLUMN IF NOT EXISTS stream text;
  CREATE TABLE IF NOT EXISTS financial_products.repo_connections (
    developer_id uuid NOT NULL REFERENCES financial_products.users(id),
    repository text NOT NULL,
    installation_id bigint NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (developer_id, repository)
  );
  ${approvalColumns("repo_connections")}
  -- The repository's stable id at the git host when Mynt checked who can push to it (repo-ownership.ts): a later
  -- connection by that name must still be that repository.
  ALTER TABLE financial_products.repo_connections ADD COLUMN IF NOT EXISTS repo_id text;
  -- How it was approved (github: the developer's own push permission, re-checked; admin; managed) and when GitHub
  -- last confirmed it.
  ALTER TABLE financial_products.repo_connections ADD COLUMN IF NOT EXISTS approved_via text;
  ALTER TABLE financial_products.repo_connections ADD COLUMN IF NOT EXISTS checked_at timestamptz;
  -- Mynt's own managed repositories need no admin: their connections are approved (connectManaged approves new ones).
  UPDATE financial_products.repo_connections SET approval = '${APPROVED}'
  WHERE approval = '${PENDING}' AND (repository IN (SELECT repository FROM financial_products.managed_repository_names)
    OR repository IN (SELECT managed_repository FROM financial_products.app_repositories WHERE managed_repository IS NOT NULL));
`;

const iso = (v: unknown) => (v == null ? null : new Date(v as string).toISOString());
const numOrNull = (v: unknown) => (v == null ? null : Number(v));
type Row = Record<string, unknown>;
const toBuild = ({ agent_token_hash: _, audit_token_hash: __, ...r }: Row): Build => ({
  ...(r as unknown as Build),
  cost_usd: Number(r.cost_usd ?? 0),
  cap_usd: Number(r.cap_usd),
  agent_cost_usd: numOrNull(r.agent_cost_usd),
  sandbox_cost_usd: numOrNull(r.sandbox_cost_usd),
  audit_cost_usd: numOrNull(r.audit_cost_usd),
  created_at: iso(r.created_at)!,
  updated_at: iso(r.updated_at)!,
  finished_at: iso(r.finished_at),
  box_sandbox_id: (r.box_sandbox_id as string | null) ?? null,
  box_until: iso(r.box_until),
  mode: r.mode === "session" ? "session" : "once",
  finish_requested_at: iso(r.finish_requested_at),
  finish_reason: (r.finish_reason as string | null) ?? null,
  finish_delivered_at: iso(r.finish_delivered_at),
  sandbox_started_at: iso(r.sandbox_started_at),
  continued_from: (r.continued_from as string | null) ?? null,
  base_branch: (r.base_branch as string | null) ?? null,
  base_commit: (r.base_commit as string | null) ?? null,
  audit_started_at: iso(r.audit_started_at),
  audit_state: (r.audit_state as AuditState | null) ?? null,
  next_step: (r.next_step as string | null) ?? null,
  solana: !!r.solana,
  solana_env: (r.solana_env as Build["solana_env"]) ?? null,
  solana_toolchain: (r.solana_toolchain as ToolchainRecord | null) ?? null,
  activity_offset: Number(r.activity_offset ?? 0),
  kind: (r.kind as string | null) ?? null,
  workspace_conversation_id: (r.workspace_conversation_id as string | null) ?? null,
});
// The build's own coding sandbox, which it may stop and whose machine time is its own: not a workspace's.
const ownSandbox = (b: Pick<Build, "sandbox_id" | "workspace_conversation_id">) => (b.workspace_conversation_id ? null : b.sandbox_id);

// What builds need of Mynt's Solana programs (src/solana/): the addresses reserved for an app, so the agent
// declares them, and a place for the programs Mynt itself built while verifying.
export interface BuildSolanaHooks {
  programsForApp(appId: string): Promise<{ name: string; cluster: string; program_id: string; status: string }[]>;
  recordArtifacts(
    buildId: string,
    artifacts: {
      name: string;
      declared_id: string | null;
      sha256: string;
      size: number;
      program: Uint8Array;
      idl: unknown;
      reported_sha256?: string;
      cargo_lock_sha256?: string | null;
      // The workspace exactly as it went into the build container (for the mainnet program gate), as read back.
      sources?: { sha256: string; files: Record<string, string>; binary?: Record<string, string>; links?: Record<string, string> } | null;
      // Every crate of the Cargo.lock the build used, and the source of those not on Mynt's crate allowlist.
      deps?: { sha256: string; data: unknown } | null;
      depinfo?: { sha256: string; data: unknown } | null;
      idl_source?: "build" | null;
      toolchain?: ToolchainRecord;
    }[],
  ): Promise<string[]>;
  artifacts(buildId: string): Promise<{ name: string; sha256: string }[]>;
  recordIdl(buildId: string, name: string, idl: unknown): Promise<void>;
}
// The largest program Mynt reads back from its verify sandbox.
const MAX_PROGRAM_BYTES = 4 * 1024 * 1024;
// The largest captured workspace source or dependency capture (solana-verify.sh caps each at 16 MB of files; JSON
// adds escaping and base64).
const MAX_SOURCES_BYTES = 24 * 1024 * 1024;
// A Solana program is an ELF file.
const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);

// Files the agent reads and writes inside the sandbox. A sandbox host's file API may only accept paths under
// the sandbox user's home (/home/user) or /tmp.
// The coding agent works in Mynt's workspaces/coding-build folder; its job files live under job/ there.
const BUILD_JOB = `${workspaceCwd("coding-build")}/job`;
const FILES = { spec: `${BUILD_JOB}/build.json`, status: `${BUILD_JOB}/status.json`, result: `${BUILD_JOB}/result.json`, sdk: `${BUILD_JOB}/sdk` };
const WORKSPACE = "/home/user/workspace/app";
// Mynt's live preview of the app while the agents code: its script, in the coding workspace, and Vite's port.
const DEV_PREVIEW = `${workspaceCwd("coding-build")}/scripts/dev_preview.sh`;
export const LIVE_PREVIEW_PORT = 5173;
export const LIVE_PREVIEW_BACKOFF = 6;
// What a failed audit left behind, kept on the build before its sandbox is deleted.
type AuditRun = { attempt: number; result: string | null; exit_code: number | null; error: string | null; summary: string | null; log: string | null; report_written: boolean };
// Mynt's own record of the audit in progress, kept on the build: which attempt this is (a second one runs only when
// the first ended without a complete report for no reason of time or budget), when it started, the hash Mynt took of
// the auditor's read-only copy of the source before it started, and the sandboxes' machine cost then.
export type AuditState = { attempt: number; started_at: string; tree_sha256: string; sandbox_base_usd: number; model_usd_before: number };
export const AUDIT_ATTEMPTS = 2;

// Where the auditor's report is written and read back (Mynt reads it; the auditor's script writes it).
export const AUDIT_REPORT_FILE = `${VERIFY_DIR}/maxwell.json`;
// What the auditor is started with: Mynt's build-audit workspace as its working folder and its job file. The same
// for a build's audit and for a production code review (production-reviews.ts), which differ only in the workflows,
// the limits and the model the job names.
export function auditorJob(
  config: Pick<BuildConfig, "maxwellRepo" | "maxwellCommit">,
  o: { workflows: string[]; minutes: number; budgetUsd: number; model: string; attempt: number; attempts: number },
) {
  return {
    prompt: "Audit the application described in job/audit.json, following CLAUDE.md and its skills.",
    workspace: "build-audit",
    budgetUsd: o.budgetUsd,
    jobFiles: {
      "job/audit.json": JSON.stringify(
        {
          app_dir: VERIFY_AUDIT_SRC,
          maxwell_repo: config.maxwellRepo,
          maxwell_commit: config.maxwellCommit ?? "",
          output: AUDIT_REPORT_FILE,
          workflows: o.workflows,
          minutes: o.minutes,
          // What this attempt may spend, Maxwell's own runs included (they go through the same token), and on what.
          budget_usd: Math.floor(o.budgetUsd * 100) / 100,
          model: o.model,
          attempt: o.attempt,
          attempts: o.attempts,
        },
        null,
        2,
      ),
    },
  };
}

const hashToken = (t: string) => createHash("sha256").update(t).digest("hex");
// The agent's activity log is read up to ACTIVITY_CHUNK bytes at a time, a few chunks a tick (more once the agent has
// exited, to read it to the end), and each build keeps its latest ACTIVITY_KEEP entries.
const ACTIVITY_CHUNK = 256 * 1024;
const ACTIVITY_CHUNKS_PER_TICK = 8;
const ACTIVITY_CHUNKS_AT_END = 64;
export const ACTIVITY_KEEP = 5000;
// Someone following a build gets its log read at most this often (get_build_activity reads it when it's older).
const ACTIVITY_FRESH_MS = 1000;

// The complete lines in `buf`, read from the log one byte before the offset when `prefixed` (that byte is a newline
// when the offset is at the start of a line), and how many bytes past the offset are now dealt with. A line longer
// than a whole chunk (a huge tool result, say) is skipped rather than waited for; a shorter one with no newline yet
// is still being written, and waits.
export function activityLines(buf: Buffer, prefixed: boolean, chunk: number): { consumed: number; lines: string[] } {
  let start = 0;
  if (prefixed) {
    if (buf.length === 0) return { consumed: 0, lines: [] };
    start = 1;
    if (buf[0] !== 0x0a) {
      // Partway through a line being skipped: drop the rest of it.
      const nl = buf.indexOf(0x0a, 1);
      if (nl < 0) return { consumed: buf.length - 1, lines: [] };
      start = nl + 1;
    }
  }
  const skipped = start - (prefixed ? 1 : 0);
  const body = buf.subarray(start);
  const last = body.lastIndexOf(0x0a);
  if (last < 0) return { consumed: skipped + (body.length >= chunk ? body.length : 0), lines: [] };
  const lines = body.subarray(0, last + 1).toString("utf8").split("\n").filter((l) => l.trim());
  return { consumed: skipped + last + 1, lines };
}
const OUT = "/home/user/mynt-out";
const SOLANA_INSTALLER = ENV_FILES.installer;

export class BuildService {
  private timer: NodeJS.Timeout | null = null;
  solana: BuildSolanaHooks | null = null;
  // Build once (build-releases.ts): where the release signing key lives, and where verified images are kept. Both
  // are needed; without either, builds are verified as before and nothing is kept or signed (and every record says so).
  confidential: ConfidentialHost | null = null;
  imageStore: () => ImageStore | null = () => imageStoreFromEnv();
  // How Mynt's server reads an exported archive out of the verification sandbox (the host's signed link).
  releaseFetch: typeof fetch = (...a) => fetch(...a);
  private storing = new Map<string, { settled: boolean; error: string | null; bytes: number; images: number }>();
  private lastImageCollection = 0;

  private constructor(
    private readonly db: Db,
    private readonly store: Store,
    readonly sandboxes: SandboxHost | null,
    readonly repos: RepoAccess | null,
    readonly config: BuildConfig,
    readonly solanaEnv: SolanaBuildEnv,
    readonly usage: UsageMeter,
  ) {}

  static async open(db: Db, store: Store, sandboxes: SandboxHost | null, repos: RepoAccess | null, config: BuildConfig) {
    await db.exec(TABLES);
    const solanaEnv = await SolanaBuildEnv.open(db, sandboxes, { enabled: config.solanaSnapshot ?? true, sandboxType: config.sandboxType, maxAgeDays: config.solanaSnapshotMaxAgeDays });
    return new BuildService(db, store, sandboxes, repos, config, solanaEnv, await UsageMeter.open(db));
  }

  // ---- what a build's sandboxes cost once it has ended (usage-meter.ts) ----
  // While a build runs, its sandboxes' time is in its own cost. After it ends they stay up (its preview) until their
  // time limit, and a reopened sandbox runs for hours: that time is sampled here, from the provider's own dollars.

  private async sampleSandbox(sandboxId: string, appId: string, fromZero = false) {
    if (!this.sandboxes) return;
    const total = fromZero ? 0 : await this.sandboxes.costDollars(sandboxId);
    await this.usage.record("sandbox", sandboxId, appId, total, (d) => d, { fromZero });
  }

  // The build has just ended: its sandboxes' totals now are the baseline its later time counts from.
  private async baselineSandboxes(id: string) {
    const b = (await this.db.query("SELECT app_id::text AS app_id, CASE WHEN workspace_conversation_id IS NULL THEN sandbox_id END AS sandbox_id, verify_sandbox_id FROM financial_products.build_runs WHERE id = $1", [id])).rows[0] as Row | undefined;
    if (!b?.app_id) return;
    for (const sid of [b.sandbox_id, b.verify_sandbox_id]) if (sid) await this.sampleSandbox(sid as string, b.app_id as string).catch(() => undefined);
  }

  // Ended builds' sandboxes within their time limit, and reopened sandboxes, once.
  async sampleUsage() {
    if (!this.sandboxes) return;
    await this.usage.start("sandbox");
    const rows = (
      await this.db.query(
        `SELECT app_id::text AS app_id, CASE WHEN workspace_conversation_id IS NULL THEN sandbox_id END AS sandbox_id, verify_sandbox_id, box_sandbox_id, finished_at FROM financial_products.build_runs
         WHERE app_id IS NOT NULL AND ((status = ANY($1) AND finished_at > now() - make_interval(secs => $2)) OR (box_sandbox_id IS NOT NULL AND box_until > now() - interval '1 hour'))`,
        [TERMINAL, this.config.ttlSeconds + 3600],
      )
    ).rows as Row[];
    for (const r of rows) {
      const ids = [...(r.finished_at ? [r.sandbox_id, r.verify_sandbox_id] : []), r.box_sandbox_id].filter(Boolean) as string[];
      for (const sid of ids) await this.sampleSandbox(sid, r.app_id as string).catch((e) => console.error(`Sandbox usage of ${sid}: ${(e as Error).message}`));
    }
  }
  private usageTimer: NodeJS.Timeout | null = null;

  get enabled() {
    return this.sandboxes !== null && !!this.config.agentBackend && !!this.config.publicUrl;
  }

  // ---- the agent (Claude Code, run by Mynt in the sandbox) ----

  // A fresh proxy token for the build; it replaces any earlier one, so only the current agent can call.
  private async mintAgentToken(buildId: string) {
    const token = `mynt_agent_${randomBytes(24).toString("base64url")}`;
    await this.db.query("UPDATE financial_products.build_runs SET agent_token_hash = $2 WHERE id = $1", [buildId, hashToken(token)]);
    return token;
  }

  async agentTokenActive(token: string) {
    return !!(await this.agentRun(token));
  }

  // The run a live agent token belongs to, for the proxy's meter. The coding agent (with whatever it starts)
  // spends against the build's cap; Mynt's auditor against its own budget, on its own model.
  meter: AgentMeter | null = null;
  // App workspaces, once they're open (app-workspaces.ts): their turns' tokens and spend.
  workspaces: BuildWorkspaceHooks | null = null;
  async agentRun(token: string): Promise<AgentRun | null> {
    const h = hashToken(token);
    const r = await this.one("SELECT id, cap_usd FROM financial_products.build_runs WHERE agent_token_hash = $1 AND status <> ALL($2)", [h, TERMINAL]);
    if (r) return { key: `build:${r.id}`, capUsd: Number(r.cap_usd) };
    const a = await this.one("SELECT id FROM financial_products.build_runs WHERE audit_token_hash = $1 AND status <> ALL($2)", [h, TERMINAL]);
    if (a) return { key: `audit:${a.id}`, capUsd: this.config.audit.capUsd, model: this.config.audit.model };
    // A turn in an app's workspace (app-workspaces.ts).
    return this.workspaces ? this.workspaces.agentRun(token) : null;
  }

  // Mynt's auditor: its own token (the coding agent's is retired), budget and model.
  // Its whole budget is BUILD_AUDIT_CAP_USD across its attempts: the proxy meters them under one key and refuses calls
  // once it's spent, and a second attempt's runner gets only what's left.
  private async startAuditor(b: Build, sandbox: string, o: { prompt: string; workspace: string; jobFiles: Record<string, string>; budgetUsd: number }) {
    const token = `mynt_agent_${randomBytes(24).toString("base64url")}`;
    await this.db.query("UPDATE financial_products.build_runs SET agent_token_hash = NULL, audit_token_hash = $2, audit_started_at = now() WHERE id = $1", [b.id, hashToken(token)]);
    return launchAgent(this.sandboxes!, this.config, sandbox, { ...o, model: this.config.audit.model, token });
  }

  // What Mynt's audit has spent on the model so far, over all its attempts: the larger of what the proxy metered
  // and what the runners reported (the current one's, plus what earlier attempts had spent when they ended).
  private async auditModelUsd(b: Build, runnerUsd: number) {
    const before = b.audit_state?.model_usd_before ?? 0;
    return Math.max(before + runnerUsd, this.meter ? await this.meter.spent(`audit:${b.id}`) : 0);
  }

  // The auditor in the verification sandbox, with its job file (attempt 2 is told why it's running again).
  private async launchAudit(b: Build, vid: string, attempt: number, budgetUsd: number) {
    const { audit } = this.config;
    return this.startAuditor(b, vid, auditorJob(this.config, { workflows: audit.workflows, minutes: audit.minutes, budgetUsd, model: audit.model, attempt, attempts: AUDIT_ATTEMPTS }));
  }

  private async metered(id: string) {
    return this.meter ? this.meter.spent(`build:${id}`) : 0;
  }

  // Claude Code in one of the build's sandboxes, with a fresh proxy token for the build.
  private async startAgent(b: Build, sandbox: string, o: { prompt: string; budgetUsd: number; workspace: string; jobFiles: Record<string, string> }) {
    return launchAgent(this.sandboxes!, this.config, sandbox, { ...o, token: await this.mintAgentToken(b.id) });
  }

  private agentState(sandbox: string, processId: string) {
    return agentState(this.sandboxes!, sandbox, processId);
  }

  // The pinned Solana toolchain, installed in the background (a few minutes, about 2 GB); the agents wait for
  // ~/.mynt-solana/env before they use it. A sandbox booted from the pre-built environment checks it against the
  // hash Mynt kept first (holding the env file back until it passes); the installer then finds it complete, or
  // (when the check wiped it, or ended any other way and Mynt's wipe ran) installs it afresh.
  private async installSolana(sandbox: string, env?: SolanaEnvSnapshot) {
    await this.sandboxes!.writeFile(sandbox, SOLANA_INSTALLER, SOLANA_TOOLCHAIN_SCRIPT);
    let check = "";
    if (env) {
      await this.solanaEnv.writeCheck(sandbox);
      check = this.solanaEnv.backgroundCheck(env);
    }
    await this.sandboxes!.exec(sandbox, `${check}bash ${SOLANA_INSTALLER} > /home/user/.mynt-solana-install.log 2>&1`, { detached: true });
  }

  // A Solana sandbox: booted from the pre-built environment when there is one (a snapshot that won't boot is
  // dropped, and the sandbox starts plain; a transient host error is retried by the worker instead), else plain.
  // Returns the environment it booted from.
  private async solanaSandbox(opts: Parameters<SandboxHost["createSandbox"]>[0], solana: boolean) {
    const env = solana ? await this.solanaEnv.ready().catch(() => null) : null;
    if (env) {
      try {
        const sandbox = await this.sandboxes!.createSandbox({ ...opts, snapshot: env.snapshot_id });
        await this.solanaEnv.used(env);
        return { sandbox, env };
      } catch (e) {
        await this.solanaEnv.bootFailed(env, e);
      }
    }
    return { sandbox: await this.sandboxes!.createSandbox(opts), env: undefined };
  }

  // ---- persistence ----

  private async one(sql: string, params: unknown[] = []) {
    return (await this.db.query(sql, params)).rows[0] as Row | undefined;
  }

  async get(id: string) {
    const r = await this.one("SELECT * FROM financial_products.build_runs WHERE id::text = $1", [id]);
    return r && toBuild(r);
  }

  // The builds a developer may see: those of every app in their workspaces (whoever started them), and their own
  // builds for no app.
  async listVisible(userId: string, status?: string, appId?: string) {
    const rows = (
      await this.db.query(
        `SELECT * FROM financial_products.build_runs b
         WHERE ((b.app_id IS NULL AND b.developer_id = $1)
             OR b.app_id IN (SELECT a.id FROM financial_products.apps a
                             WHERE a.workspace_id IN (SELECT workspace_id FROM financial_products.workspace_members WHERE user_id = $1)
                                OR (a.workspace_id IS NULL AND a.owner_id = $1)))
           AND ($2::text IS NULL OR b.status = $2) AND ($3::text IS NULL OR b.app_id::text = $3)
         ORDER BY b.created_at DESC LIMIT 200`,
        [userId, status ?? null, appId ?? null],
      )
    ).rows as Row[];
    return rows.map(toBuild);
  }

  // What a new build's cap may be, for a caller that lets the developer pick one (the studio): the default cap, what's
  // left of the developer's month and (for an app in a workspace with its own budget) the workspace's, the smallest
  // budget start accepts, and the cap a session build must be above. start() still checks all of it.
  async budget(developerId: string, appId?: string | null) {
    const monthLeft = Math.max(0, this.config.monthlyCapUsd - (await this.monthSpend(developerId)));
    const wsCap = this.config.workspaceMonthlyCapUsd ?? null;
    const workspace = appId && wsCap ? (await this.store.getApp(appId))?.workspace_id : null;
    const wsLeft = workspace && wsCap ? Math.max(0, wsCap - (await this.workspaceMonthSpend(workspace))) : null;
    const cents = (n: number) => Math.floor(n * 100) / 100;
    return {
      default_cap_usd: this.config.capUsd,
      month_left_usd: cents(monthLeft),
      workspace_left_usd: wsLeft === null ? null : cents(wsLeft),
      min_cap_usd: MIN_BUILD_BUDGET_USD,
      session_cap_above_usd: SESSION_FINISH_RESERVE_USD,
    };
  }

  // This month's spend on the workspace's apps' builds, counting a build still running at its whole cap (what it may
  // yet spend), so concurrent builds can't overrun the workspace's budget.
  async workspaceMonthSpend(workspaceId: string) {
    const r = await this.one(
      `SELECT COALESCE(SUM(CASE WHEN b.status = ANY($2) THEN b.cost_usd ELSE GREATEST(b.cap_usd, b.cost_usd) END), 0) AS s
       FROM financial_products.build_runs b JOIN financial_products.apps a ON a.id = b.app_id
       WHERE a.workspace_id = $1 AND b.created_at >= date_trunc('month', now())`,
      [workspaceId, TERMINAL],
    );
    return Number(r?.s ?? 0) + (this.workspaces ? await this.workspaces.workspaceMonthSpend(workspaceId) : 0);
  }

  // Someone leaving a workspace: their running builds of its apps stop, and sandboxes they reopened close.
  async stopFor(developerId: string, appIds: string[]): Promise<{ stopped: string[]; failed: string[] }> {
    if (!appIds.length) return { stopped: [], failed: [] };
    const rows = (
      await this.db.query(
        `SELECT * FROM financial_products.build_runs WHERE developer_id = $1 AND app_id::text = ANY($2)
           AND (status <> ALL($3) OR (box_sandbox_id IS NOT NULL AND box_until > now()))`,
        [developerId, appIds, TERMINAL],
      )
    ).rows as Row[];
    const stopped = [];
    const failed = [];
    for (const b of rows.map(toBuild)) {
      try {
        if (!TERMINAL.includes(b.status)) await this.stop(b, "Its developer left the app's workspace");
        if (b.box_sandbox_id) await this.closeBox(b);
        const now = await this.get(b.id);
        if (now && (!TERMINAL.includes(now.status) || (now.box_sandbox_id && now.box_until && Date.parse(now.box_until) > Date.now()))) failed.push(b.id);
        else stopped.push(b.id);
      } catch (e) {
        console.error(`Build ${b.id} stop: ${(e as Error).message}`);
        failed.push(b.id);
      }
    }
    return { stopped, failed };
  }

  // Whether someone other than the build's starter may drive its sandbox (run commands in it, open its editor):
  // the sandbox holds a git credential, so only with their own approved connection to its repository, or when that
  // is the app's Mynt-managed repository, or when there's none.
  async mayDrive(b: Build, developerId: string) {
    if (b.developer_id === developerId || !b.repository) return true;
    const set = b.app_id ? await this.appRepository(b.app_id) : null;
    if (set && (set.managed_repository === b.repository || (set.managed && set.repository === b.repository))) return true;
    return (await connectionApproval(this.db, developerId, b.repository)) === APPROVED;
  }

  async listFor(developerId: string | null, status?: string, appId?: string) {
    const rows = (
      await this.db.query(
        `SELECT * FROM financial_products.build_runs WHERE ($1::uuid IS NULL OR developer_id = $1) AND ($2::text IS NULL OR status = $2)
         AND ($3::text IS NULL OR app_id::text = $3)
         ORDER BY created_at DESC LIMIT 200`,
        [developerId, status ?? null, appId ?? null],
      )
    ).rows as Row[];
    return rows.map(toBuild);
  }

  // When each build first reached provisioning, coding and verifying, from its timeline (build_events): what its
  // durations are measured from.
  async phaseStarts(ids: string[]): Promise<Map<string, PhaseStarts>> {
    const out = new Map<string, PhaseStarts>();
    if (!ids.length) return out;
    const rows = (
      await this.db.query(
        `SELECT build_id::text AS build_id, phase, min(at) AS at FROM financial_products.build_events
         WHERE build_id = ANY($1::uuid[]) AND phase = ANY($2) GROUP BY build_id, phase`,
        [ids, ["provisioning", "coding", "verifying"]],
      )
    ).rows as Row[];
    for (const r of rows) out.set(r.build_id as string, { ...out.get(r.build_id as string), [r.phase as string]: iso(r.at) });
    return out;
  }

  async events(buildId: string) {
    const rows = (await this.db.query("SELECT at, phase, message, data FROM financial_products.build_events WHERE build_id = $1 ORDER BY at", [buildId])).rows as Row[];
    return rows.map((r) => ({ at: iso(r.at), phase: r.phase, message: r.message, data: r.data }));
  }

  // A step of Mynt's verification: on the timeline, and as the build's phase while it is still verifying, so whoever
  // follows the build sees each step (the checks, the audit and its time limit) rather than one line for its whole run.
  private async verifyStep(buildId: string, message: string, data: unknown = {}) {
    await this.db.query("UPDATE financial_products.build_runs SET phase_message = $2, updated_at = now() WHERE id = $1 AND status = 'verifying'", [buildId, message]);
    await this.event(buildId, "verifying", message, data);
  }

  private async event(buildId: string, phase: string, message: string, data: unknown = {}) {
    await this.db.query("INSERT INTO financial_products.build_events (id, build_id, phase, message, data) VALUES ($1, $2, $3, $4, $5)", [
      randomUUID(),
      buildId,
      phase,
      message,
      JSON.stringify(data),
    ]);
  }

  // Whether it applied. A build that ended (stopped, say, while this tick was provisioning it) is never moved back to
  // a running status: a non-terminal status only replaces a non-terminal one.
  private async update(id: string, fields: Partial<Build>): Promise<boolean> {
    // A build that ends says why where its phase is shown (the studio's chat and panel read phase_message), not
    // only in `error`: otherwise a failed build still reads "Verifying in a clean sandbox".
    if (fields.status && TERMINAL.includes(fields.status) && fields.error && fields.phase_message === undefined) fields = { ...fields, phase_message: fields.error };
    const keys = Object.keys(fields) as (keyof Build)[];
    if (keys.length === 0) return true;
    const sets = keys.map((k, i) => `${k} = $${i + 2}`);
    const values = keys.map((k) =>
      k === "maxwell" || k === "readiness" || k === "agent_report" || k === "audit_state" || k === "solana_check" || k === "solana_env" || k === "solana_toolchain" ? JSON.stringify(fields[k]) : fields[k],
    );
    const terminal = fields.status && TERMINAL.includes(fields.status);
    const reviving = fields.status && !terminal;
    const r = await this.db.query(
      `UPDATE financial_products.build_runs SET ${sets.join(", ")}, updated_at = now()${terminal ? ", finished_at = now()" : ""} WHERE id = $1${
        reviving ? ` AND status <> ALL($${keys.length + 2})` : ""
      } RETURNING id`,
      reviving ? [id, ...values, TERMINAL] : [id, ...values],
    );
    if (terminal && r.rows.length) await this.baselineSandboxes(id).catch(() => undefined);
    return r.rows.length > 0;
  }

  async monthSpend(developerId: string) {
    const r = await this.one(
      "SELECT COALESCE(SUM(cost_usd), 0) AS s FROM financial_products.build_runs WHERE developer_id = $1 AND created_at >= date_trunc('month', now())",
      [developerId],
    );
    // With what the developer's turns in app workspaces have spent (a running turn counts at its cap).
    return Number(r?.s ?? 0) + (this.workspaces ? await this.workspaces.monthSpend(developerId) : 0);
  }

  // A developer's connection waits for an admin's approval (repo-approvals.ts), unless it's one of Mynt's managed
  // repositories, which Mynt created for their app (`managed`).
  async connectRepository(developerId: string, repository: string, installationId: number, managed = false) {
    await this.db.query(
      `INSERT INTO financial_products.repo_connections (developer_id, repository, installation_id, approval) VALUES ($1, $2, $3, $4)
       ON CONFLICT (developer_id, repository) DO UPDATE SET installation_id = EXCLUDED.installation_id,
         ${managed ? `approval = '${APPROVED}', approved_via = 'managed'` : reapprovalOnConflict("repo_connections", "TRUE", true)}`,
      [developerId, repository.toLowerCase(), installationId, managed ? APPROVED : PENDING],
    );
    if (managed) await this.db.query("UPDATE financial_products.repo_connections SET approved_via = 'managed' WHERE developer_id = $1 AND repository = $2", [developerId, repository.toLowerCase()]);
  }

  // The GitHub account linked to each developer's sign-in, for the push check (repo-ownership.ts); set at startup.
  identity: LinkedAccountsService | null = null;
  // How long GitHub's answer about a connection holds before a build asks again.
  static OWNERSHIP_TTL_MS = 10 * 60_000;
  // Push checks a developer may run a minute (each asks GitHub a few things).
  static OWNERSHIP_CHECKS_PER_MINUTE = 10;

  // Throws ("waiting for an admin to approve access to …") unless the developer's connection is approved. One approved
  // by the developer's own push permission is checked with GitHub again once the last answer is older than
  // OWNERSHIP_TTL_MS: gone (no push, no linked account, the repository changed) puts it back with an admin. GitHub
  // unreachable doesn't block it (an answer that recently said yes stands while GitHub is down); admins' approvals
  // and Mynt's managed repositories aren't re-checked.
  async requireApprovedConnection(developerId: string, repository: string) {
    const repo = repository.toLowerCase();
    const row = await this.one(
      `SELECT approval, approved_via, repo_id, installation_id, (checked_at IS NULL OR checked_at < now() - make_interval(secs => $3)) AS stale
       FROM financial_products.repo_connections WHERE developer_id = $1 AND repository = $2`,
      [developerId, repo, BuildService.OWNERSHIP_TTL_MS / 1000],
    );
    if (row?.approval === APPROVED && row.approved_via === "github" && row.stale && this.repos) {
      const check = await checkRepoOwnership({
        repos: this.repos,
        identity: this.identity,
        userId: developerId,
        repository: repo,
        installationId: Number(row.installation_id),
        recordedRepoId: (row.repo_id as string | null) ?? null,
      });
      if (check.approved) await this.db.query("UPDATE financial_products.repo_connections SET checked_at = now() WHERE developer_id = $1 AND repository = $2", [developerId, repo]);
      else if (check.reason !== "unreachable" && check.reason !== "no_identity") {
        await this.db.query(
          `UPDATE financial_products.repo_connections SET approval = $3, approval_note = $4, approved_via = NULL, decided_by = NULL, decided_at = NULL
           WHERE developer_id = $1 AND repository = $2 AND approval = $5 AND approved_via = 'github'`,
          [developerId, repo, PENDING, check.message, APPROVED],
        );
        await this.store.audit(developerId, "repository_access_withdrawn", repository, { reason: check.reason });
        throw new Error(`${repository}: ${check.message.replace(/, so an admin approves it.*$/, "")}; it now waits for an admin to approve it again`);
      }
    }
    requireApproved((row?.approval as string | undefined) ?? null, repository);
  }

  // The installation hosting may fetch the developer's source with: only through an approved connection.
  async sourceInstallation(developerId: string, repository: string) {
    const r = await this.one("SELECT installation_id FROM financial_products.repo_connections WHERE developer_id = $1 AND repository = $2 AND approval = $3", [
      developerId,
      repository.toLowerCase(),
      APPROVED,
    ]);
    return r ? Number(r.installation_id) : null;
  }

  async repositories(developerId: string) {
    const rows = (await this.db.query(
      "SELECT repository, approval, approval_note, created_at FROM financial_products.repo_connections WHERE developer_id = $1 ORDER BY repository",
      [developerId],
    )).rows as { repository: string; approval: string; approval_note: string | null; created_at: string }[];
    return rows.map((r) => ({ ...r, managed: this.isManaged(r.repository) }));
  }

  private async installation(developerId: string, repository: string) {
    const r = await this.one("SELECT installation_id FROM financial_products.repo_connections WHERE developer_id = $1 AND repository = $2", [
      developerId,
      repository.toLowerCase(),
    ]);
    return r ? Number(r.installation_id) : null;
  }

  // ---- the app's repository: Mynt-managed by default, or the developer's own ----

  // Mynt keeps a private repository per app on its git host (src/git-host.ts), so builds push, pull requests open,
  // deploy_app fetches and continue_from works with no account of the developer's there. A developer can use their
  // own repository instead, from the start or later.
  managedHost: GitRepoHost | null = null;

  isManaged(repository: string | null) {
    return !!this.managedHost && !!repository && this.managedHost.owns(repository);
  }

  // Also recognises an app's recorded managed repository by its stored name.
  managedRepository(repository: string | null) {
    return repository ? isManagedRepository(this.db, this.managedHost, repository) : Promise.resolve(false);
  }

  // The guard every connect-by-name path uses (src/git-host.ts).
  refuseManaged(repository: string) {
    return refuseManagedRepository(this.db, this.managedHost, repository);
  }

  async appRepository(appId: string) {
    const r = await this.one("SELECT repository, managed, managed_repository, created_at FROM financial_products.app_repositories WHERE app_id = $1", [appId]);
    return r
      ? { repository: r.repository as string, managed: !!r.managed, managed_repository: (r.managed_repository as string | null) ?? null, created_at: iso(r.created_at)! }
      : null;
  }

  // The repository an app's builds push to when none is named: the one set for the app, or else a private one Mynt
  // creates for it the first time. null when Mynt has no managed repositories and the app has none set.
  async repositoryForApp(developer: User, appId: string): Promise<string | null> {
    const set = await this.appRepository(appId);
    if (set) {
      if (set.managed && !(await this.installation(developer.id, set.repository))) await this.connectManaged(developer.id, set.repository);
      return set.repository;
    }
    if (!this.managedHost || !this.repos) return null;
    let created: { repository: string; access: number };
    try {
      // Named by the app's id only: nothing about the app or its developer is in the name.
      created = await this.managedHost.create(`mynt-app-${appId}`, "An app built with Mynt");
    } catch (e) {
      throw new Error(`Mynt couldn't create the app's repository (${(e as Error).message}); connect your own with connect_repository and pass it as repository`);
    }
    await this.db.query("INSERT INTO financial_products.managed_repository_names (repository) VALUES ($1) ON CONFLICT DO NOTHING", [created.repository]);
    // If the developer set their own repository meanwhile, that choice stands; the managed one is still recorded.
    await this.db.query(
      `INSERT INTO financial_products.app_repositories (app_id, repository, managed, managed_repository) VALUES ($1, $2, true, $2)
       ON CONFLICT (app_id) DO UPDATE SET managed_repository = COALESCE(app_repositories.managed_repository, EXCLUDED.managed_repository)`,
      [appId, created.repository],
    );
    // Another request may have set the app's repository first (even the developer's own, with set_app_repository):
    // the managed access is only ever recorded for the managed repository itself.
    const stored = (await this.appRepository(appId))!;
    if (stored.managed && stored.repository === created.repository) await this.connectRepository(developer.id, stored.repository, created.access, true);
    else if (stored.managed && !(await this.installation(developer.id, stored.repository))) await this.connectManaged(developer.id, stored.repository);
    return stored.repository;
  }

  // An app workspace's access to the app's repository (app-workspaces.ts), as a build of the app gets it: the app's
  // repository (Mynt-managed unless the developer chose theirs), checked as approved for this developer, and a
  // short-lived token to push with. Null when the deployment has no repositories.
  async repoAccessFor(developer: User, appId: string): Promise<{ repository: string; token: string } | null> {
    if (!this.repos) return null;
    const repository = await this.repositoryForApp(developer, appId);
    if (!repository) return null;
    if (!(await this.installation(developer.id, repository)))
      throw new Error(`Repository '${repository}' isn't connected; run connect_repository first`);
    await this.requireApprovedConnection(developer.id, repository);
    const { token } = await this.repos.tokenFor(repository, (await this.installation(developer.id, repository))!);
    return { repository: repository.toLowerCase(), token };
  }

  // A teammate deploying a build of the app gets the same approved access to the app's own managed repository its
  // builders have (hosting fetches the source through the deployer's connection). Only that app's managed
  // repository, current or recorded; anything else is refused by the deploy's own approval check.
  async ensureManagedConnection(developerId: string, appId: string, repository: string) {
    const set = await this.appRepository(appId);
    const repo = repository.toLowerCase();
    if (!set || (set.managed_repository !== repo && !(set.managed && set.repository === repo))) return;
    if (!(await this.installation(developerId, repo))) await this.connectManaged(developerId, repo);
  }

  private async connectManaged(developerId: string, repository: string) {
    const access = await this.managedHost?.access();
    if (!access) throw new Error("Mynt's managed repositories aren't available right now");
    await this.connectRepository(developerId, repository, access, true);
  }

  // The developer's own connected repository for the app's next builds, instead of the managed one.
  // Or back to the app's own managed repository, the one exception to the guard here.
  async setAppRepository(developer: User, appId: string, repository: string) {
    const repo = repository.toLowerCase();
    const before = await this.appRepository(appId);
    if (before?.managed_repository && before.managed_repository === repo) {
      await this.db.query("UPDATE financial_products.app_repositories SET repository = $2, managed = true, created_at = now() WHERE app_id = $1", [appId, repo]);
      if (!(await this.installation(developer.id, repo))) await this.connectManaged(developer.id, repo);
      return { app_id: appId, repository: repo, managed: true, previous: before.repository };
    }
    await this.refuseManaged(repo);
    if (!(await this.installation(developer.id, repo))) throw new Error(`Repository '${repository}' isn't connected; run connect_repository first`);
    await this.db.query(
      `INSERT INTO financial_products.app_repositories (app_id, repository, managed) VALUES ($1, $2, false)
       ON CONFLICT (app_id) DO UPDATE SET repository = EXCLUDED.repository, managed = false, created_at = now()`,
      [appId, repo],
    );
    return { app_id: appId, repository: repo, managed: false, previous: before?.repository ?? null };
  }

  // A short-lived, read-only token for the app's managed repository, so the developer can clone their code
  // (to keep it, or to move it to a repository of their own).
  async managedReadToken(appId: string) {
    // Also after the app moved to the developer's own repository: that's how they carry its branches over.
    const set = await this.appRepository(appId);
    if (!set?.managed_repository || !this.managedHost) return null;
    return { repository: set.managed_repository, ...(await this.managedHost.readCredentials(set.managed_repository)), expires_in_minutes: 60 };
  }

  // ---- lifecycle ----

  async start(
    developer: User,
    opts: { goal: string; app_id?: string; repository?: string; cap_usd?: number; solana?: boolean; mode?: "once" | "session"; continue_from?: string; kind?: string },
  ) {
    if (opts.kind) requireAppKind(opts.kind);
    // Continuing an earlier build: the agents start from the branch it pushed, on the same app and repository, or
    // (a build that ended blocked or failed, with no verified branch) from the source Mynt kept of it.
    let base: Build | null = null;
    let fromSource = false;
    if (opts.continue_from) {
      const prev = await this.get(opts.continue_from);
      if (!prev || !(await canSeeBuild(this.store, developer, prev))) throw new Error(`No build of yours with id '${opts.continue_from}' to continue from`);
      if (!TERMINAL.includes(prev.status)) throw new Error(`Build ${prev.id} is still ${prev.status}: steer it, or stop it before continuing from it`);
      // A build whose push Mynt confirmed (it verified the pushed commit, commit_sha, and opened its pull request)
      // continues from that branch. One that didn't ship has no such branch: it continues from its packaged source,
      // which Mynt keeps for a while when verification blocks or fails a build (build-sources.ts).
      const verified = !!prev.repository && !!prev.branch && !!(prev.commit_sha || prev.pr_url);
      fromSource = !verified && !!(await keptSource(this.db, prev.id));
      if (!verified && !fromSource)
        throw new Error(
          `Build ${prev.id} pushed no verified branch, and Mynt isn't keeping its source (kept for ${KEPT_SOURCE_DAYS} days when verification blocks or fails a build), so there's nothing to continue from: start a new build without continue_from`,
        );
      if (opts.app_id && prev.app_id && opts.app_id !== prev.app_id) throw new Error(`Build ${prev.id} is for another app`);
      // The app moved to the developer's own repository since: that build's branch is in the managed one.
      const now = prev.app_id ? await this.appRepository(prev.app_id) : null;
      // A branch lives in one repository. A kept source doesn't: it carries on wherever this build pushes.
      const moved = verified && ((opts.repository && opts.repository.toLowerCase() !== prev.repository) || (now && !now.managed && now.repository !== prev.repository));
      if (moved && (await this.managedRepository(prev.repository!)))
        throw new Error(
          `Build ${prev.id} is in the app's previous managed repository (${prev.repository}); push its branch (${prev.branch}) to your own repository first (get_app_repository gives a clone credential), then start the build there`,
        );
      if (verified && opts.repository && opts.repository.toLowerCase() !== prev.repository) throw new Error(`Build ${prev.id} pushed to ${prev.repository}, not ${opts.repository}`);
      base = prev;
      opts = { ...opts, app_id: opts.app_id ?? prev.app_id ?? undefined, repository: verified ? prev.repository! : (opts.repository ?? prev.repository ?? undefined), solana: opts.solana ?? (prev.solana || undefined) };
    }
    const cap = Math.min(opts.cap_usd ?? this.config.capUsd, this.config.capUsd);
    // A session finishes itself while SESSION_FINISH_RESERVE_USD is still left for shipping: a cap no bigger than that
    // would finish it as soon as it starts.
    if (opts.mode === "session" && cap <= SESSION_FINISH_RESERVE_USD)
      throw new Error(
        `A session build needs a cap above US$${SESSION_FINISH_RESERVE_USD} (it keeps that much to ship the work when it finishes); start it with a bigger cap_usd, or as a one-off build`,
      );
    const spent = await this.monthSpend(developer.id);
    // A build reserves its whole cap, so say which limit it hit: the month is used up, or this cap is more than
    // what's left (and how much a smaller cap may be).
    const left = Math.max(0, this.config.monthlyCapUsd - spent);
    if (left < MIN_BUILD_BUDGET_USD) throw new Error(`Monthly build budget used up (US$${spent.toFixed(2)} of US$${this.config.monthlyCapUsd} spent this month)`);
    if (cap > left)
      throw new Error(
        `This build's cap (US$${cap}) is more than this month's remaining build budget (US$${left.toFixed(2)} of US$${this.config.monthlyCapUsd}); start it with cap_usd of at most ${Math.floor(left * 100) / 100}`,
      );
    // The app's workspace has its own monthly budget too, shared by everyone building its apps.
    const wsCap = this.config.workspaceMonthlyCapUsd ?? null;
    const workspace = opts.app_id && wsCap ? (await this.store.getApp(opts.app_id))?.workspace_id : null;
    if (workspace && wsCap) {
      const wsSpent = await this.workspaceMonthSpend(workspace);
      const wsLeft = Math.max(0, wsCap - wsSpent);
      if (wsLeft < MIN_BUILD_BUDGET_USD) throw new Error(`The workspace's monthly build budget is used up (US$${wsSpent.toFixed(2)} of US$${wsCap} spent this month)`);
      if (cap > wsLeft)
        throw new Error(
          `This build's cap (US$${cap}) is more than the workspace's remaining build budget this month (US$${wsLeft.toFixed(2)} of US$${wsCap}); start it with cap_usd of at most ${Math.floor(wsLeft * 100) / 100}`,
        );
    }
    // No repository named: the app's own (Mynt-managed unless the developer chose theirs).
    if (!opts.repository && opts.app_id) {
      const repository = await this.repositoryForApp(developer, opts.app_id);
      if (repository) opts = { ...opts, repository };
    }
    if (opts.repository && (await this.managedRepository(opts.repository))) {
      // The one exception to the guard (refuseManagedRepository): the caller's own app's managed repository, in a build
      // of that app. Never another app's.
      const set = opts.app_id ? await this.appRepository(opts.app_id) : null;
      if (!set?.managed || set.repository !== opts.repository.toLowerCase()) throw new Error(`Repository '${opts.repository}' isn't this app's`);
      if (!(await this.installation(developer.id, opts.repository))) await this.connectManaged(developer.id, opts.repository);
    }
    if (opts.repository && !(await this.installation(developer.id, opts.repository)))
      throw new Error(`Repository '${opts.repository}' isn't connected; run connect_repository first`);
    if (opts.repository) await this.requireApprovedConnection(developer.id, opts.repository);
    const id = randomUUID();
    // The Solana toolchain when asked for, or when the app has programs reserved.
    const solana = opts.solana ?? (!!opts.app_id && !!this.solana && (await this.solana.programsForApp(opts.app_id)).length > 0);
    const mode = opts.mode ?? "once";
    await this.db.query(
      `INSERT INTO financial_products.build_runs (id, developer_id, app_id, goal, repository, status, cap_usd, solana, mode, continued_from, base_branch, base_commit, kind)
       VALUES ($1, $2, $3, $4, $5, 'queued', $6, $7, $8, $9, $10, $11, $12)`,
      [id, developer.id, opts.app_id ?? null, opts.goal, opts.repository?.toLowerCase() ?? null, cap, solana, mode, base?.id ?? null, fromSource ? null : (base?.branch ?? null), fromSource ? null : (base?.commit_sha ?? null), opts.kind ?? null],
    );
    const what = mode === "session" ? "Session build" : "Build";
    const from = !base ? "" : fromSource ? `, continuing from the source Mynt kept of build ${base.id}` : `, continuing from ${base.branch}`;
    await this.event(id, "queued", `${what} queued with a US$${cap} cap${from}`, base ? { continued_from: base.id, ...(fromSource ? { from: "kept_source" } : {}) } : {});
    return (await this.get(id))!;
  }

  // Ends a session: the agent gets the finish message once its current turn is over, ships the work (review,
  // checks, preview, push) and exits, and Mynt verifies it as any build. Spend stops only when the build ends.
  // `reason`: the developer's finish_build, or Mynt's own before the sandbox's time limit ("ttl") or the cap ("cap").
  // Claimed in the database first, so concurrent calls write one finish item, and a steer can't slip in after it.
  async finish(build: Build, reason: "developer" | "ttl" | "cap" = "developer") {
    if (build.mode !== "session") throw new Error("Only a session build is finished with finish_build; this build ships on its own");
    if (!build.sandbox_id || !AGENT_PHASES.includes(build.status)) throw new Error(`Build is ${build.status}; only a running session can be finished`);
    const claimed = await this.one(
      "UPDATE financial_products.build_runs SET finish_requested_at = now(), updated_at = now() WHERE id = $1 AND finish_requested_at IS NULL AND status = ANY($2) RETURNING finish_requested_at",
      [build.id, AGENT_PHASES],
    );
    if (!claimed) {
      const now = await this.get(build.id);
      if (now?.finish_requested_at) return { finishing: true, since: now.finish_requested_at };
      throw new Error(`Build is ${now?.status ?? "gone"}; only a running session can be finished`);
    }
    await this.db.query("UPDATE financial_products.build_runs SET finish_reason = $2 WHERE id = $1", [build.id, reason]);
    const why = {
      developer: "The developer finished the session",
      ttl: "The session is near its sandbox's time limit, so Mynt finished it",
      cap: "The session has spent most of its cap, so Mynt finished it",
    }[reason];
    await this.event(build.id, build.status, `${why}: the agent ships the work, then Mynt verifies it`);
    // The claim stands even if the agent can't be reached right now: the finish is what everyone now relies on, and
    // the worker writes the item on its next ticks until it's delivered.
    await this.deliverFinish(build.id, build.sandbox_id, reason).catch((e) => console.error(`Build ${build.id} finish: ${(e as Error).message}; retrying`));
    return { finishing: true, since: iso(claimed.finish_requested_at)! };
  }

  // Ships an app workspace's tree (app-workspaces.ts): the workspace's ship turn has reviewed, checked and committed
  // the work; Mynt pushes it to the build's own branch and verifies it in a clean sandbox exactly as any build. The
  // build's sandbox is the workspace's, which the build never stops. Returns the build, verifying (or failed, saying
  // why).
  async shipFromWorkspace(
    developer: User,
    o: { app_id: string; conversation_id: string; sandbox_id: string; goal: string; repository: string | null; solana?: boolean; cap_usd?: number; push: (branch: string) => Promise<void> },
  ) {
    const cap = Math.min(o.cap_usd ?? this.config.capUsd, this.config.capUsd);
    const id = randomUUID();
    const branch = o.repository && this.repos ? `mynt/build-${id.slice(0, 8)}` : null;
    if (o.repository && this.repos) await this.requireApprovedConnection(developer.id, o.repository);
    await this.db.query(
      `INSERT INTO financial_products.build_runs (id, developer_id, app_id, goal, repository, status, cap_usd, solana, mode, sandbox_id, sandbox_started_at, branch, workspace_conversation_id, phase_message)
       VALUES ($1, $2, $3, $4, $5, 'pushing', $6, $7, 'session', $8, now(), $9, $10, 'Shipping from the app workspace')`,
      [id, developer.id, o.app_id, o.goal, o.repository?.toLowerCase() ?? null, cap, !!o.solana, o.sandbox_id, branch, o.conversation_id],
    );
    await this.event(id, "pushing", "Shipping the app workspace's work: Mynt verifies it in a clean sandbox", { conversation_id: o.conversation_id });
    const b = (await this.get(id))!;
    try {
      if (branch) {
        await o.push(branch);
        await this.event(id, "pushing", `Pushed the workspace's work to ${branch}`);
      }
      await this.startVerification(b);
    } catch (e) {
      const error = failureMessage(e);
      await this.update(id, { status: "failed", error, next_step: "Ship again from the workspace; nothing was verified." });
      await this.event(id, "failed", error);
    }
    return (await this.get(id))!;
  }

  private async deliverFinish(buildId: string, sandbox: string, reason: string) {
    await this.toInbox(sandbox, { finish: true, reason, message: SESSION_FINISH_PROMPT }, "-finish");
    await this.db.query("UPDATE financial_products.build_runs SET finish_delivered_at = now() WHERE id = $1", [buildId]);
  }

  // A running session: record a finish the runner started itself (idle), so steering stops; finish it before the
  // sandbox's time limit or the cap would end it with the work unshipped; and say when messages that arrived while it
  // was finishing weren't delivered.
  private async followSession(b: Build, state: AgentState | null, running: boolean, cost: number) {
    if (state?.finish && !b.finish_requested_at) {
      const set = await this.one(
        "UPDATE financial_products.build_runs SET finish_requested_at = now(), finish_reason = $2, finish_delivered_at = now(), updated_at = now() WHERE id = $1 AND finish_requested_at IS NULL RETURNING id",
        [b.id, state.finish],
      );
      if (set)
        await this.event(b.id, b.status, state.finish === "idle" ? "The session was idle too long: the agent ships the work, then Mynt verifies it" : `The session is finishing (${state.finish})`);
      b = { ...b, finish_requested_at: new Date().toISOString() };
    } else if (b.finish_requested_at && !b.finish_delivered_at) {
      // Claimed but not yet in the agent's inbox (it couldn't be reached then): deliver it now, unless the runner is
      // already finishing anyway.
      if (state?.finish) await this.db.query("UPDATE financial_products.build_runs SET finish_delivered_at = now() WHERE id = $1", [b.id]);
      else if (running) await this.deliverFinish(b.id, b.sandbox_id!, b.finish_reason ?? "developer").catch((e) => console.error(`Build ${b.id} finish: ${(e as Error).message}; retrying`));
    }
    if (running && !b.finish_requested_at && !state?.finish) {
      // The sandbox's own clock, from when Mynt asked for it, not the build's queueing time.
      const since = Date.parse(b.sandbox_started_at ?? b.created_at);
      const nearTtl = Date.now() - since > Math.max(0, this.config.ttlSeconds - SESSION_TTL_MARGIN_S) * 1000;
      if (nearTtl) await this.finish(b, "ttl").catch((e) => console.error(`Build ${b.id} finish: ${(e as Error).message}`));
      else if (cost >= sessionCapThreshold(b.cap_usd)) await this.finish(b, "cap").catch((e) => console.error(`Build ${b.id} finish: ${(e as Error).message}`));
    }
    // Once per build, even if moving on to verification is retried over several ticks.
    if (!running && (state?.undelivered ?? 0) > 0) {
      const said = await this.one("SELECT 1 FROM financial_products.build_events WHERE build_id = $1 AND data->>'undelivered' IS NOT NULL", [b.id]);
      if (!said)
        await this.event(
          b.id,
          b.status,
          `${state!.undelivered} message(s) arrived while the session was finishing and weren't delivered; send them in a new build with continue_from`,
          { undelivered: state!.undelivered },
        );
    }
  }

  // An item for the runner's inbox, written under a dot-name and renamed into place, so the runner never reads half
  // of one.
  private async toInbox(sandbox: string, item: unknown, suffix = "") {
    const name = `${Date.now()}-${randomUUID().slice(0, 8)}${suffix}.json`;
    const tmp = `${AGENT_DIR}/inbox/.${name}`;
    await this.sandboxes!.writeFile(sandbox, tmp, JSON.stringify(item));
    const r = await this.sandboxes!.exec(sandbox, `mv -f ${shellQuote(tmp)} ${shellQuote(`${AGENT_DIR}/inbox/${name}`)}`, { timeoutSeconds: 30 });
    if (r.exitCode !== 0) throw new Error("Couldn't deliver the message to the agent");
  }

  private async retireKey(build: Build) {
    await this.db.query("UPDATE financial_products.build_runs SET agent_token_hash = NULL, audit_token_hash = NULL WHERE id = $1", [build.id]);
    if (build.sandbox_key_id) await this.store.revokeApiKey(build.sandbox_key_id).catch(() => {});
  }

  async stop(build: Build, reason: string, status: BuildStatus = "stopped") {
    if (TERMINAL.includes(build.status)) return build;
    await this.retireKey(build);
    this.previewTicks.delete(build.id); // stopped, or over budget (stop is how a build goes over budget)
    // What the agent did last, read before its sandbox goes, briefly: a stuck sandbox mustn't hold up a stop.
    if (AGENT_PHASES.includes(build.status)) await this.collectActivitySafely((await this.get(build.id)) ?? build, { maxChunks: 4, timeoutSeconds: 10, toEnd: true });
    // A workspace's sandbox outlives the build shipped from it.
    const own = ownSandbox(build);
    if (own && this.sandboxes) {
      await this.sandboxes.stop(own).catch(() => {});
    }
    if (build.verify_sandbox_id && this.sandboxes) await this.sandboxes.stop(build.verify_sandbox_id).catch(() => {});
    await this.update(build.id, { status, error: reason });
    await this.event(build.id, status, reason);
    return (await this.get(build.id))!;
  }

  async steer(build: Build, message: string) {
    if (!build.sandbox_id || !AGENT_PHASES.includes(build.status)) throw new Error(`Build is ${build.status}; only a running agent can be steered`);
    // Checked against the database as it is now, not as this request loaded it: a session that started finishing in
    // the meantime (finish_build, or the runner's own idle finish, recorded by the worker) takes no more messages.
    const open = await this.one(
      "UPDATE financial_products.build_runs SET updated_at = now() WHERE id = $1 AND finish_requested_at IS NULL AND status = ANY($2) RETURNING id",
      [build.id, AGENT_PHASES],
    );
    if (!open) {
      const now = await this.get(build.id);
      if (now?.finish_requested_at) throw new Error("The session is finishing; continue in a new build with continue_from once it ends");
      throw new Error(`Build is ${now?.status ?? "gone"}; only a running agent can be steered`);
    }
    // The runner interrupts the current turn and sends this as the next one. (If a finish lands between this check
    // and the write, the runner holds this message back and the build's timeline says it wasn't delivered.)
    await this.toInbox(build.sandbox_id, { message });
    await this.event(build.id, build.status, "Steered by the developer", { message });
  }

  // The agent's stored activity. Without `after`: the latest `limit` entries, newest first. With `after` (a cursor
  // from an earlier call): the entries after it, oldest first. `cursor` is the newest seq returned (or already
  // seen), to pass as `after` next time; it stays put while nothing new has arrived. The words of a message being
  // written (text_delta entries) are returned only to a caller that asks for them (`textDeltas`), and the agent's
  // thinking (`thinking` entries, and thinking_delta ones to a caller that also asks for deltas) only to a caller that
  // asks for its reasoning (`reasoning`), so a caller that doesn't know them sees what it always did.
  async activity(build: Build, opts: { limit?: number; after?: number; textDeltas?: boolean; reasoning?: boolean } = {}) {
    const n = Math.max(1, Math.min(200, Math.floor(opts.limit ?? 30)));
    const hidden = [
      ...(opts.textDeltas === true ? [] : ["text_delta"]),
      ...(opts.reasoning === true ? [] : ["thinking"]),
      ...(opts.reasoning === true && opts.textDeltas === true ? [] : ["thinking_delta"]),
    ];
    const rows = (
      opts.after == null
        ? await this.db.query("SELECT seq, at, type, summary, stream FROM financial_products.build_activity WHERE build_id = $1 AND NOT (type = ANY($3::text[])) ORDER BY seq DESC LIMIT $2", [build.id, n, hidden])
        : await this.db.query("SELECT seq, at, type, summary, stream FROM financial_products.build_activity WHERE build_id = $1 AND seq > $2 AND NOT (type = ANY($4::text[])) ORDER BY seq LIMIT $3", [build.id, opts.after, n, hidden])
    ).rows as Row[];
    const activity = rows.map((r) => ({ seq: Number(r.seq), at: iso(r.at)!, type: r.type as string, summary: r.summary as string, ...(r.stream ? { stream: r.stream as string } : {}) }));
    // The oldest entry still kept: past the per-build limit, the oldest go, so a follower whose cursor is below
    // first_seq - 1 has missed some.
    const first = (await this.db.query("SELECT MIN(seq) AS m FROM financial_products.build_activity WHERE build_id = $1", [build.id])).rows[0] as Row | undefined;
    return { activity, cursor: activity.reduce((m, a) => Math.max(m, a.seq), opts.after ?? 0), first_seq: first?.m == null ? null : Number(first.m) };
  }

  // Someone is following the agent: read its log now if the last read is older than ACTIVITY_FRESH_MS and none is
  // under way, one chunk, briefly. Rate-limited per build, so followers polling fast cost at most one read a second.
  async freshenActivity(b: Build) {
    if (!this.sandboxes || !b.sandbox_id || !AGENT_PHASES.includes(b.status)) return;
    if (this.collecting.has(b.id) || Date.now() - (this.lastCollect.get(b.id) ?? 0) < ACTIVITY_FRESH_MS) return;
    await this.collectActivitySafely(b, { maxChunks: 1, timeoutSeconds: 10 });
  }

  // Per build: when its log was last read, whether a read is under way, and what's known of the messages being
  // written as of the offset read up to (see activity.ts). A reader that starts at another offset (another reader
  // got there first, or Mynt restarted) starts without it.
  private lastCollect = new Map<string, number>();
  private collecting = new Set<string>();
  private streams = new Map<string, { offset: number; state: StreamState }>();

  private forgetActivity(buildId: string) {
    this.lastCollect.delete(buildId);
    this.streams.delete(buildId);
  }

  // Reads what the agent wrote to its stream-json log since last time into build_activity: a chunk at a time,
  // base64-encoded so byte offsets stay exact, complete lines only. The new offset is claimed in the same transaction
  // that stores the rows, so two readers never store the same lines. What the agent says is its own account: shown
  // to the developer, never trusted.
  async collectActivity(b: Build, maxChunks = ACTIVITY_CHUNKS_PER_TICK, timeoutSeconds = 60): Promise<{ complete: boolean; offset: number } | null> {
    if (!this.sandboxes || !b.sandbox_id) return null;
    this.collecting.add(b.id);
    this.lastCollect.set(b.id, Date.now());
    try {
      return await this.readActivity(b, maxChunks, timeoutSeconds);
    } finally {
      this.collecting.delete(b.id);
    }
  }

  private async readActivity(b: Build, maxChunks: number, timeoutSeconds: number): Promise<{ complete: boolean; offset: number }> {
    let offset = b.activity_offset;
    for (let i = 0; i < maxChunks; i++) {
      // From one byte before the offset, so the first byte says whether the offset is at the start of a line.
      const from = Math.max(0, offset - 1);
      const want = ACTIVITY_CHUNK + (offset > 0 ? 1 : 0);
      const r = await this.sandboxes!.exec(
        b.sandbox_id!,
        `f=${AGENT_DIR}/agent.jsonl; if [ -f "$f" ]; then tail -c +${from + 1} "$f" | head -c ${want} | base64 -w0; fi`,
        { timeoutSeconds },
      );
      if (r.exitCode !== 0) return { complete: false, offset };
      const buf = Buffer.from(r.stdout.trim(), "base64");
      const { consumed, lines } = activityLines(buf, offset > 0, ACTIVITY_CHUNK);
      if (consumed === 0) return { complete: true, offset };
      // The words of messages being written, carried from the last read only if it ended where this one starts;
      // a copy, kept only if this read's offset is claimed.
      const known = this.streams.get(b.id);
      const state = known && known.offset === offset ? known.state.clone() : new StreamState();
      const entries = lines
        .map((line) => parseJson<Record<string, unknown>>(line))
        .filter((m): m is Record<string, unknown> => !!m)
        .flatMap((m) => state.entries(m));
      entries.push(...state.flush());
      // All of the chunk's entries in one statement; if the database refuses that, one at a time, each on its own
      // savepoint, so an entry it won't take is dropped and the offset still moves on: one bad line never stalls it.
      let claimed: boolean;
      try {
        claimed = await this.storeActivity(b.id, offset, offset + consumed, entries, false);
      } catch (e) {
        console.error(`Build ${b.id} activity: storing entries one by one (${(e as Error).message})`);
        claimed = await this.storeActivity(b.id, offset, offset + consumed, entries, true);
      }
      if (!claimed) return { complete: true, offset };
      offset += consumed;
      this.streams.set(b.id, { offset, state });
      if (buf.length < want) return { complete: true, offset }; // read to the end of what's there
    }
    return { complete: false, offset };
  }

  private storeActivity(buildId: string, from: number, to: number, entries: ActivityEntry[], oneByOne: boolean) {
    return inTransaction(this.db, async (tx) => {
      const moved = await tx.query("UPDATE financial_products.build_runs SET activity_offset = $3 WHERE id = $1 AND activity_offset = $2 RETURNING id", [buildId, from, to]);
      if (moved.rows.length === 0) return false;
      if (entries.length === 0) return true;
      let top = Number(((await tx.query("SELECT COALESCE(MAX(seq), 0) AS m FROM financial_products.build_activity WHERE build_id = $1", [buildId])).rows[0] as Row).m);
      const insert = "INSERT INTO financial_products.build_activity (build_id, seq, type, summary, stream) VALUES ";
      if (!oneByOne) {
        const values = entries.map((_, k) => `($1, $${k * 4 + 2}, $${k * 4 + 3}, $${k * 4 + 4}, $${k * 4 + 5})`);
        await tx.query(insert + values.join(", "), [buildId, ...entries.flatMap((e, k) => [top + k + 1, e.type, e.summary, e.stream ?? null])]);
        top += entries.length;
      } else {
        for (const e of entries) {
          await tx.query("SAVEPOINT activity_entry");
          try {
            await tx.query(insert + "($1, $2, $3, $4, $5)", [buildId, top + 1, e.type, e.summary, e.stream ?? null]);
            await tx.query("RELEASE SAVEPOINT activity_entry");
            top += 1;
          } catch (err) {
            await tx.query("ROLLBACK TO SAVEPOINT activity_entry");
            console.error(`Build ${buildId} activity: dropped an entry the database refused (${(err as Error).message})`);
          }
        }
      }
      // Only a build's latest ACTIVITY_KEEP entries are kept.
      await tx.query("DELETE FROM financial_products.build_activity WHERE build_id = $1 AND seq <= $2", [buildId, top - ACTIVITY_KEEP]);
      return true;
    });
  }

  // Activity is a convenience: failing to read it never fails or holds up a build. When it should have been read to
  // the end (the agent exited, or the build is ending) and wasn't, say how much was left unread.
  private async collectActivitySafely(b: Build, opts: { maxChunks?: number; timeoutSeconds?: number; toEnd?: boolean } = {}) {
    try {
      const r = await this.collectActivity(b, opts.maxChunks, opts.timeoutSeconds);
      // Read to the end: nothing more will stream.
      if (opts.toEnd) this.forgetActivity(b.id);
      if (r && !r.complete && opts.toEnd && this.sandboxes && b.sandbox_id) {
        const size = await this.sandboxes.exec(b.sandbox_id, `stat -c %s ${AGENT_DIR}/agent.jsonl 2>/dev/null || echo 0`, { timeoutSeconds: opts.timeoutSeconds ?? 30 });
        const left = Math.max(0, Number(size.stdout.trim()) - r.offset);
        if (left > 0) console.error(`Build ${b.id} activity: ${left} bytes of the agent's log were left unread`);
      }
    } catch (e) {
      console.error(`Build ${b.id} activity: ${(e as Error).message}`);
    }
  }

  // The build's box: the sandbox the coding agents work in, for as long as it's up (during the build and, once
  // it has shipped, while its preview runs). Everything a developer does there goes on the build's timeline.
  private async box(build: Build): Promise<string> {
    if (this.sandboxes && build.box_sandbox_id && build.box_until && Date.parse(build.box_until) > Date.now()) {
      if (!(await this.prepareBox(build))) throw new Error("The reopened sandbox is still starting; try again in a few seconds");
      return build.box_sandbox_id;
    }
    if (!this.sandboxes || !build.sandbox_id) throw new Error("This build has no sandbox");
    if (build.status === "stopped" || build.status === "over_budget") throw new Error(`The build is ${build.status}; its sandbox is gone (reopen_sandbox starts a fresh one on its branch)`);
    const s = await this.sandboxes.getSandbox(build.sandbox_id);
    if (!["ready", "idle", "running", "provisioned"].includes(s.state)) throw new Error(`The build's sandbox is ${s.state}`);
    return build.sandbox_id;
  }

  async boxExec(build: Build, command: string, timeoutSeconds = 60) {
    const id = await this.box(build);
    const t = Math.max(1, Math.min(BOX_TIMEOUT_MAX, Math.floor(timeoutSeconds)));
    await this.event(build.id, "box", "The developer ran a command in the sandbox", { command });
    const r = await this.sandboxes!.exec(id, `cd ${WORKSPACE} 2>/dev/null || cd ~; ${command}`, { timeoutSeconds: t });
    return { exit_code: r.exitCode, stdout: boxOutput(r.stdout), stderr: boxOutput(r.stderr) };
  }

  // A file's contents, or a directory's listing (paths relative to the app unless absolute).
  async boxFiles(build: Build, path = ".") {
    const id = await this.box(build);
    const target = path.startsWith("/") ? path : `${WORKSPACE}/${path}`;
    const r = await this.sandboxes!.exec(id, `if [ -d ${shellQuote(target)} ]; then echo DIR; ls -la ${shellQuote(target)}; else echo FILE; head -c ${BOX_OUTPUT_LIMIT} ${shellQuote(target)}; fi`, { timeoutSeconds: 30 });
    if (r.exitCode !== 0) return { path: target, error: boxOutput(r.stderr) || "Not found" };
    const [kind, ...rest] = r.stdout.split("\n");
    return kind === "DIR" ? { path: target, listing: boxOutput(rest.join("\n")) } : { path: target, content: boxOutput(rest.join("\n")) };
  }

  // What the agents changed so far: git status and diff of the app.
  async boxDiff(build: Build) {
    const id = await this.box(build);
    const r = await this.sandboxes!.exec(id, `cd ${WORKSPACE} && git status --short && echo ---- && git diff HEAD --stat && echo ---- && git diff HEAD`, { timeoutSeconds: 60 });
    return { exit_code: r.exitCode, diff: boxOutput(r.stdout), stderr: boxOutput(r.stderr) };
  }

  // VS Code in the browser on the sandbox, next to the agents: a token-gated URL plus a password.
  async openEditor(build: Build) {
    const id = await this.box(build);
    const password = randomBytes(18).toString("base64url");
    await this.sandboxes!.writeFile(id, EDITOR_CONFIG, editorConfig(password));
    const r = await this.sandboxes!.exec(id, editorCommand(WORKSPACE), { timeoutSeconds: 300 });
    if (r.exitCode !== 0) throw new Error(`The editor didn't start: ${boxOutput(r.stderr).slice(-500)}`);
    const { url } = await this.sandboxes!.host(id, EDITOR_PORT);
    await this.event(build.id, "box", "The developer opened the editor");
    return { url, password, note: "Opens VS Code on the app the agents are building, with a terminal. Edits land in the same working tree; tell the agents with steer_build." };
  }

  // A fresh sandbox on a finished build's pushed branch: the app checked out where the agents had it, the coding
  // team's workspace beside it, a short-lived GitHub token to push with, for a few hours.
  async reopen(build: Build, hours = 4) {
    if (!this.sandboxes) throw new Error("Sandboxes aren't configured on this deployment");
    if (!TERMINAL.includes(build.status)) throw new Error(`The build is still ${build.status}: use its own sandbox`);
    if (!build.repository || !build.branch || !this.repos) throw new Error("This build pushed no branch, so there's nothing to reopen");
    if (build.box_sandbox_id && build.box_until && Date.parse(build.box_until) > Date.now()) return { sandbox: "already open", until: build.box_until };
    const installation = await this.installation(build.developer_id, build.repository);
    if (!installation) throw new Error(`Mynt's GitHub App can't reach ${build.repository} any more`);
    await this.requireApprovedConnection(build.developer_id, build.repository);
    const { token } = await this.repos.tokenFor(build.repository, installation);
    const ttl = Math.round(Math.max(1, Math.min(8, hours)) * 3600);
    const s = await this.sandboxes.createSandbox({
      name: `mynt-box-${build.id}`,
      type: this.config.sandboxType,
      ttlSeconds: ttl,
      labels: { mynt_build: build.id, mynt_role: "box" },
      env: { GITHUB_REPOSITORY: build.repository, GITHUB_TOKEN: token, MYNT_BRANCH: build.branch, ...(this.config.publicUrl ? { MYNT_API_BASE: `${this.config.publicUrl}/v1` } : {}) },
    });
    const until = new Date(Date.now() + ttl * 1000).toISOString();
    await this.db.query("UPDATE financial_products.build_runs SET box_sandbox_id = $2, box_until = $3, updated_at = now() WHERE id = $1", [build.id, s.id, until]);
    // A new machine: its cost counts from zero.
    if (build.app_id) await this.sampleSandbox(s.id, build.app_id, true).catch(() => undefined);
    await this.event(build.id, "box", "The developer reopened the build's sandbox on its branch", { until });
    return { sandbox: "provisioning", until };
  }

  // Once a reopened sandbox is up: the branch checked out (the token through a credential helper, never in the
  // URL or the remote), and the coding workspace written beside it.
  private async prepareBox(build: Build) {
    const id = build.box_sandbox_id!;
    const s = await this.sandboxes!.getSandbox(id);
    if (!["ready", "idle", "running", "provisioned"].includes(s.state)) return false;
    if ((await this.sandboxes!.readFile(id, `${OUT}/box.ready`)) !== null) return true;
    const helper = `!f() { echo username=x-access-token; echo password=$GITHUB_TOKEN; }; f`;
    const r = await this.sandboxes!.exec(
      id,
      `set -e; git config --global credential.helper ${shellQuote(helper)}; git config --global user.name "Mynt"; git config --global user.email "builds@mynt.invalid"; rm -rf ${WORKSPACE}; git clone --quiet --branch "$MYNT_BRANCH" "https://github.com/$GITHUB_REPOSITORY.git" ${WORKSPACE}; mkdir -p ${OUT}; touch ${OUT}/box.ready; git -C ${WORKSPACE} log --oneline -1`,
      { timeoutSeconds: 300 },
    );
    if (r.exitCode !== 0) throw new Error(`Couldn't check out ${build.branch}: ${boxOutput(r.stderr).slice(-300)}`);
    for (const [path, content] of Object.entries(workspaceFiles("coding-build"))) await this.sandboxes!.writeFile(id, `${workspaceCwd("coding-build")}/${path}`, content);
    if (build.solana) await this.installSolana(id);
    return true;
  }

  async boxReady(build: Build) {
    if (!build.box_sandbox_id) return false;
    return this.prepareBox(build);
  }

  async closeBox(build: Build) {
    if (!build.box_sandbox_id) throw new Error("No reopened sandbox for this build");
    // Its last cost, before the sandbox goes.
    if (build.app_id) await this.sampleSandbox(build.box_sandbox_id, build.app_id).catch(() => undefined);
    if (this.sandboxes) await this.sandboxes.stop(build.box_sandbox_id).catch(() => undefined);
    await this.db.query("UPDATE financial_products.build_runs SET box_sandbox_id = NULL, box_until = NULL, updated_at = now() WHERE id = $1", [build.id]);
    await this.event(build.id, "box", "The developer closed the reopened sandbox");
    return { closed: true };
  }

  // Background loop; tests call tick() directly.
  startWorker(intervalMs = Number(process.env.BUILD_POLL_MS ?? 5000)) {
    if (this.timer || !this.sandboxes) return;
    this.timer = serialLoop(() => this.tick(), intervalMs, "build worker");
    this.usageTimer = serialLoop(() => this.sampleUsage(), usageSampleMs(), "sandbox usage");
  }

  stopWorker() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    if (this.usageTimer) clearInterval(this.usageTimer);
    this.usageTimer = null;
  }

  // A provider's passing hiccup (a 5xx, a rate limit, a dropped connection) mustn't throw away a build that
  // has already spent money: retry it on the next ticks, and fail only once it has persisted this long.
  static TRANSIENT_GRACE_MS = defaultGraceMs();
  private transient = new GraceTracker(() => BuildService.TRANSIENT_GRACE_MS);

  // Retention of the image store (build-releases.ts collectImages): what nothing can run any more is removed.
  async collectImages(now = new Date()) {
    const store = this.imageStore();
    return store ? collectImages(this.db, store, { keepDays: imageKeepDays(), now }) : null;
  }

  async tick() {
    if (!this.sandboxes) return;
    if (Date.now() - this.lastImageCollection > 3600_000) {
      this.lastImageCollection = Date.now();
      await this.collectImages().catch((e) => console.error(`Image retention: ${(e as Error).name}`));
    }
    await this.solanaEnv.tick().catch((e) => console.error(`Solana build environment: ${(e as Error).message}`));
    const active = (await this.db.query(`SELECT * FROM financial_products.build_runs WHERE status <> ALL($1) ORDER BY created_at`, [TERMINAL])).rows as Row[];
    for (const r of active) {
      const build = toBuild(r);
      try {
        await this.advance(build);
        this.transient.clear(build.id);
      } catch (e) {
        if (this.transient.rideOut(build.id, e)) continue;
        const current = (await this.get(build.id)) ?? build;
        // Stopped (or otherwise ended) while this tick was in flight: its sandboxes are gone on purpose, and the
        // build keeps the status it ended with.
        if (TERMINAL.includes(current.status)) continue;
        await this.retireKey(current);
        this.previewTicks.delete(build.id);
        // What the agent did up to the failure, read before its sandbox goes.
        if (AGENT_PHASES.includes(current.status)) await this.collectActivitySafely(current, { maxChunks: ACTIVITY_CHUNKS_AT_END, timeoutSeconds: 30, toEnd: true });
        // Don't leave a failed build's machines running until their TTL.
        for (const id of [ownSandbox(current), current.verify_sandbox_id]) if (id) await this.sandboxes.stop(id).catch(() => {});
        const error = failureMessage(e);
        await this.update(build.id, { status: "failed", error });
        await this.event(build.id, "failed", error);
      }
    }
  }

  private async advance(b: Build) {
    const sandboxes = this.sandboxes!;
    // Shipped from a workspace: shipFromWorkspace hands it to verification; nothing else drives its agent.
    if (b.workspace_conversation_id && b.status !== "verifying") return;
    if (b.status === "queued") {
      const env: Record<string, string> = { MYNT_BUILD_ID: b.id };
      // A sandbox key for the app, so the agent tests against Mynt's sandbox (simulated hand-offs).
      let sandboxKeyId: string | null = null;
      if (b.app_id) {
        const { key, secret } = await this.store.createApiKey(b.developer_id, {
          app_id: b.app_id,
          environment: "sandbox",
          label: `build ${b.id.slice(0, 8)}`,
          allowed_origins: [],
        });
        sandboxKeyId = key.id;
        Object.assign(env, { MYNT_SANDBOX_KEY: secret, ...(this.config.publicUrl ? { MYNT_API_BASE: `${this.config.publicUrl}/v1` } : {}) });
      }
      if (b.repository && this.repos) {
        // Again right before the push token: the build may have been queued before approvals existed, or the
        // connection rejected since.
        await this.requireApprovedConnection(b.developer_id, b.repository);
        const installation = await this.installation(b.developer_id, b.repository);
        const { token } = await this.repos.tokenFor(b.repository, installation!);
        Object.assign(env, { GITHUB_REPOSITORY: b.repository, GITHUB_TOKEN: token, MYNT_BRANCH: `mynt/build-${b.id.slice(0, 8)}` });
      }
      const { sandbox, env: base } = await this.solanaSandbox(
        { name: `mynt-build-${b.id}`, type: this.config.sandboxType, ttlSeconds: this.config.ttlSeconds, labels: { mynt_build: b.id }, env },
        b.solana,
      );
      const moved = await this.db.query(
        `UPDATE financial_products.build_runs SET status = 'provisioning', sandbox_id = $2, sandbox_started_at = now(), sandbox_key_id = $3, branch = $4,
           solana_env = COALESCE($5::jsonb, solana_env), updated_at = now()
         WHERE id = $1 AND status = 'queued' RETURNING id`,
        [b.id, sandbox.id, sandboxKeyId, env.MYNT_BRANCH ?? null, base ? JSON.stringify({ ...b.solana_env, build: base }) : null],
      );
      if (!moved.rows.length) {
        // Stopped while the sandbox was being made: nothing may run in it.
        await sandboxes.stop(sandbox.id).catch(() => undefined);
        if (sandboxKeyId) await this.store.revokeApiKey(sandboxKeyId).catch(() => undefined);
        return;
      }
      await this.event(b.id, "provisioning", "Sandbox requested", { sandbox_id: sandbox.id, ...(base ? { solana_environment: base.key } : {}) });
      return;
    }

    if (b.status === "provisioning") {
      const s = await sandboxes.getSandbox(b.sandbox_id!);
      if (s.state === "error" || s.state === "cancelled") throw new Error(`Sandbox ${s.state}: ${s.error ?? "no detail"}`);
      if (!["ready", "idle", "running"].includes(s.state)) return;
      const jobFiles: Record<string, string> = { "job/build.json": JSON.stringify(await this.spec(b), null, 2) };
      for (const file of await this.sdkFiles(b)) jobFiles[`job/sdk/${file.path}`] = file.content;
      // A service's build gets its service type's contract (schemas, signature rule, fixtures) to keep in the repository.
      const contract = await this.serviceContract(b);
      if (contract) jobFiles[contract.path] = JSON.stringify(contract.contract, null, 2);
      if (b.solana) await this.installSolana(b.sandbox_id!, b.solana_env?.build);
      // Continuing a build that had no verified branch: the source Mynt kept of it, unpacked where the agents work.
      if (b.continued_from && !b.base_branch) {
        const kept = await restoreSource(this.db, sandboxes, { build_id: b.continued_from, sandbox_id: b.sandbox_id!, dest: WORKSPACE, work: "/home/user" });
        await this.event(b.id, "provisioning", `The source Mynt kept of build ${b.continued_from} is unpacked in the sandbox`, { source_sha256: kept.sha256 });
      }
      const session = b.mode === "session";
      const idleMs = Math.max(60_000, Math.floor(this.config.sessionIdleMs ?? SESSION_IDLE_MS));
      const processId = await this.startAgent(b, b.sandbox_id!, {
        prompt: session
          ? "Carry out the developer's first request in job/build.json in session mode, following CLAUDE.md (\"Session mode\") and its skills."
          : "Carry out the build in job/build.json, start to finish, following CLAUDE.md and its skills.",
        budgetUsd: b.cap_usd - b.cost_usd,
        workspace: "coding-build",
        jobFiles,
        // A session stays open for the developer's next message, and finishes (ships) after idling this long.
        ...(session ? { runnerEnv: { MYNT_AGENT_HOLD: "1", MYNT_AGENT_IDLE_MS: String(idleMs) }, finishPrompt: SESSION_FINISH_PROMPT } : {}),
      });
      await this.update(b.id, { status: "coding", prompt_id: processId, phase_message: "Agent started" });
      await this.event(b.id, "coding", session ? "Coding agent started in a session" : "Coding agent started", {
        agent: "claude-code",
        version: CLAUDE_CODE_VERSION,
        model: this.config.model,
        ...(session ? { idle_minutes: Math.round(idleMs / 60_000) } : {}),
      });
      return;
    }

    if (b.status === "verifying") return this.verify(b);

    // The agent is working: follow its status file, its cost, and its runner.
    const agent = await this.agentState(b.sandbox_id!, b.prompt_id!);
    // The model spend is the larger of what the agent reports and what the proxy metered (which also sees any
    // nested runs the agent started).
    const sandboxUsd = await sandboxes.costDollars(b.sandbox_id!);
    const agentUsd = Math.max(agent.cost, await this.metered(b.id));
    const cost = sandboxUsd + agentUsd;
    if (cost !== b.cost_usd || agentUsd !== b.agent_cost_usd || sandboxUsd !== b.sandbox_cost_usd)
      await this.update(b.id, { cost_usd: cost, agent_cost_usd: agentUsd, sandbox_cost_usd: sandboxUsd });
    if (cost > b.cap_usd) {
      await this.stop({ ...b, cost_usd: cost }, `Stopped at US$${cost.toFixed(2)}: over the US$${b.cap_usd} cap`, "over_budget");
      return;
    }
    const status = parseJson<{ phase?: string; message?: string }>(await sandboxes.readFile(b.sandbox_id!, FILES.status));
    const phase = status?.phase as BuildStatus | undefined;
    if (phase && AGENT_PHASES.includes(phase) && (phase !== b.status || status?.message !== b.phase_message)) {
      await this.update(b.id, { status: phase, phase_message: status?.message ?? null });
      await this.event(b.id, phase, status?.message ?? phase);
    }
    const now = phase && AGENT_PHASES.includes(phase) ? phase : b.status;
    if (agent.running && now === "coding") await this.ensureLivePreview(b);
    if (b.mode === "session") await this.followSession(b, agent.state, agent.running, cost);
    // Once the agent has exited, its log is read to the end before the build moves on.
    await this.collectActivitySafely(b, agent.running ? {} : { maxChunks: ACTIVITY_CHUNKS_AT_END, toEnd: true });
    if (agent.running) return;
    if (!agent.ok) throw new Error(`Coding agent ${agent.state?.error ?? agent.state?.last_subtype ?? `exited with code ${agent.state?.exit_code ?? "unknown"}`}`);
    await this.startVerification(b);
  }

  // The live preview while the agents code: once they've installed the app, Mynt starts its dev servers itself
  // (scripts/dev_preview.sh: the api on 3000, Vite on 5173 with hot reload) and serves 5173 at a private link,
  // once; the link works as long as the sandbox does. A preview that won't start never fails or holds up a build:
  // it's tried again on the next tick.
  // The script is cheap while it waits for the agents' install, so it runs every tick until the preview is up; once
  // it is up (to restart a dev server that died), while its dev server is up but not answering yet ("starting"), or
  // when the app has no web/ yet, every LIVE_PREVIEW_BACKOFF ticks. Entries go when the build leaves coding.
  private previewTicks = new Map<string, { n: number; slow: boolean }>();
  async ensureLivePreview(b: Build) {
    if (!this.sandboxes || !b.sandbox_id) return null;
    const seen = this.previewTicks.get(b.id) ?? { n: 0, slow: false };
    seen.n++;
    this.previewTicks.set(b.id, seen);
    if ((b.live_preview_url || seen.slow) && seen.n % LIVE_PREVIEW_BACKOFF !== 0) return b.live_preview_url;
    try {
      // The script bounds its own waits well under this.
      const r = await this.sandboxes.exec(b.sandbox_id, `bash ${DEV_PREVIEW} ${WORKSPACE}`, { timeoutSeconds: 45 });
      const said = r.stdout.trim().split("\n").at(-1);
      seen.slow = said === "no-web" || said === "starting";
      // started and running both mean the dev server answered on 5173.
      if (r.exitCode !== 0 || (said !== "started" && said !== "running")) return b.live_preview_url;
      if (b.live_preview_url) return b.live_preview_url; // restarted behind the link it already has
      const { url } = await this.sandboxes.host(b.sandbox_id, LIVE_PREVIEW_PORT);
      await this.update(b.id, { live_preview_url: url });
      // The link is a credential: it goes on the build, never on the timeline.
      await this.event(b.id, b.status, "Live preview started: the app as the agents write it, with hot reload");
      return url;
    } catch (e) {
      console.error(`Build ${b.id} live preview: ${(e as Error).message}`);
      return b.live_preview_url;
    }
  }

  // The coding agent doesn't grade its own work: Mynt packages the source and verifies it in a fresh
  // sandbox the agent never touched. The agent's report is kept, but only as advice.
  private async startVerification(b: Build) {
    const sandboxes = this.sandboxes!;
    const report = parseJson<AgentResult>(await sandboxes.readFile(b.sandbox_id!, FILES.result));
    // Coding is over: the live preview's dev servers stop first, so nothing rewrites files while they're packaged.
    this.previewTicks.delete(b.id);
    await sandboxes.exec(b.sandbox_id!, `bash ${DEV_PREVIEW} --stop >/dev/null 2>&1; true`, { timeoutSeconds: 60 }).catch(() => undefined);
    // Dependencies at any depth stay out of the source (web/node_modules and its caches among them).
    const pack = await sandboxes.exec(
      b.sandbox_id!,
      `set -e; mkdir -p ${OUT}; cd ${WORKSPACE}; tar --exclude=node_modules -czf ${OUT}/app.tgz .; sha256sum ${OUT}/app.tgz`,
      { timeoutSeconds: 300 },
    );
    const sha = pack.stdout.trim().split(/\s+/)[0];
    if (pack.exitCode !== 0 || !/^[0-9a-f]{64}$/.test(sha ?? "")) throw new Error(`Couldn't package the build's source: ${pack.stderr.slice(0, 300)}`);
    // Sandbox hosts sign download URLs for at most an hour; the verifier fetches the source as soon as it starts.
    const url = await sandboxes.downloadUrl(b.sandbox_id!, `${OUT}/app.tgz`, 3600);
    if (!/^https:\/\/[^\s'"`$\\]+$/.test(url)) throw new Error("Unexpected source URL from the sandbox host");
    // No secrets: the verifier needs none.
    const { sandbox: v, env: base } = await this.solanaSandbox(
      { name: `mynt-verify-${b.id}`, type: this.config.sandboxType, ttlSeconds: 2 * 3600, labels: { mynt_build: b.id, mynt_role: "verify" }, env: {} },
      b.solana,
    );
    await this.update(b.id, {
      ...(base ? { solana_env: { ...b.solana_env, verify: base } } : {}),
      status: "verifying",
      verify_step: "provisioning",
      verify_sandbox_id: v.id,
      source_sha256: sha,
      source_url: url,
      agent_report: report ?? null,
      phase_message: "Verifying in a clean sandbox",
    });
    await this.verifyStep(b.id, "Source packaged; independent verification started", { source_sha256: sha, verify_sandbox_id: v.id });
  }

  private async verify(b: Build) {
    const sandboxes = this.sandboxes!;
    const vid = b.verify_sandbox_id!;
    // Both sandboxes' machine time, plus what the coding agent spent on the model. Mynt's audit is on Mynt: its model
    // spend (its own meter key and budget) and, from the moment it starts, the sandboxes' machine time, which the
    // cap counts only up to then. So nothing the audit spends can push a build over its cap.
    // Shipped from a workspace: its turns' model spend and the workspace's machine time are the workspace's own (each
    // turn is metered and capped there), so the build is its verification alone.
    const own = ownSandbox(b);
    const coder = own ? parseJson<AgentState>(await sandboxes.readFile(own, `${AGENT_DIR}/state.json`)) : null;
    const auditing = b.verify_step === "audit" && b.audit_state !== null;
    const auditor = auditing ? await this.agentState(vid, b.verify_prompt_id!) : null;
    const machineUsd = (own ? await sandboxes.costDollars(own) : 0) + (await sandboxes.costDollars(vid));
    const sandboxUsd = auditing ? Math.min(machineUsd, b.audit_state!.sandbox_base_usd) : machineUsd;
    const agentUsd = own ? Math.max(coder?.cost_usd ?? 0, await this.metered(b.id)) : 0;
    const cost = sandboxUsd + agentUsd;
    // The audit's own spend, for the record only (not the cap): its model spend over all its attempts, and the
    // sandboxes' machine time while it ran.
    const auditModelUsd = auditor ? await this.auditModelUsd(b, auditor.cost) : null;
    const auditUsd = auditModelUsd === null ? null : auditModelUsd + Math.max(0, machineUsd - b.audit_state!.sandbox_base_usd);
    const parts: Partial<Build> = {};
    if (cost !== b.cost_usd || agentUsd !== b.agent_cost_usd || sandboxUsd !== b.sandbox_cost_usd) Object.assign(parts, { cost_usd: cost, agent_cost_usd: agentUsd, sandbox_cost_usd: sandboxUsd });
    if (auditUsd !== null && auditUsd !== b.audit_cost_usd) parts.audit_cost_usd = auditUsd;
    await this.update(b.id, parts);
    if (cost > b.cap_usd) {
      await this.stop({ ...b, cost_usd: cost }, `Stopped at US$${cost.toFixed(2)}: over the US$${b.cap_usd} cap`, "over_budget");
      return;
    }

    if (b.verify_step === "provisioning") {
      const state = (await sandboxes.getSandbox(vid)).state;
      if (state === "error" || state === "cancelled") throw new Error(`Verification sandbox ${state}`);
      if (!["ready", "idle", "running"].includes(state)) return;
      // Booted from the pre-built environment: checked against the hash Mynt kept before anything else runs. It is
      // used only on exit 0 (matched). Exit 3 means the check wiped it; anything else (a timeout, no status) is
      // wiped by Mynt's own command, confirmed, or the sandbox is replaced by a plain one. The Solana run then
      // installs the toolchain and pulls the image as it would without a snapshot.
      let base = b.solana_env?.verify;
      if (base) {
        await this.solanaEnv.writeCheck(vid);
        const started = Date.now();
        const c = await sandboxes.exec(vid, this.solanaEnv.checkCommand(base), { timeoutSeconds: 300 }).catch((e) => ({ exitCode: null, stdout: "", stderr: (e as Error).message }));
        const ok = c.exitCode === 0;
        let wiped = c.exitCode === 3;
        if (!ok && !wiped) {
          const w = await sandboxes.exec(vid, SOLANA_ENV_WIPE_COMMAND, { timeoutSeconds: 120 }).catch(() => null);
          wiped = w?.exitCode === 0 && /^wiped$/m.test(w.stdout);
        }
        const data = { solana_environment: base.key, verified: ok, check_exit: c.exitCode, check_seconds: Math.round((Date.now() - started) / 1000) };
        if (!ok) await this.solanaEnv.invalidate(base, `a sandbox booted from it failed its check (exit ${c.exitCode ?? "none"})`);
        if (!ok && !wiped) {
          // Neither matched nor confirmed wiped: this machine isn't used. A plain one replaces it.
          await sandboxes.stop(vid).catch(() => undefined);
          const fresh = await sandboxes.createSandbox({ name: `mynt-verify-${b.id}-plain`, type: this.config.sandboxType, ttlSeconds: 2 * 3600, labels: { mynt_build: b.id, mynt_role: "verify" }, env: {} });
          await this.update(b.id, { verify_sandbox_id: fresh.id, solana_env: { ...b.solana_env, verify: undefined } });
          await this.verifyStep(b.id, "The pre-built Solana environment couldn't be checked or wiped; verifying in a plain sandbox instead", { ...data, verify_sandbox_id: fresh.id });
          return;
        }
        await this.verifyStep(b.id, ok ? "The pre-built Solana environment matched Mynt's record" : "The pre-built Solana environment didn't match Mynt's record; installing the toolchain afresh", data);
        if (!ok) base = undefined;
      }
      // The toolchain this verification builds and tests with, kept with the programs it builds.
      const solana_toolchain = toolchainRecord(base ? { source: "snapshot", snapshot_id: base.snapshot_id } : { source: "install" });
      await this.update(b.id, { solana_toolchain });
      b = { ...b, solana_toolchain };
      await this.writeVerifier(b, vid);
      // Mynt fetches the source in the clean sandbox and reads, itself, whether the hash-verified archive has an
      // Anchor workspace. If it does, Mynt's Solana build runs first, on its own, so the programs are read back
      // before any of the app's code runs on the machine; then the checks.
      const fetched = await sandboxes.exec(vid, `bash ${VERIFY_DIR}/verify.sh --fetch '${b.source_url}' ${b.source_sha256}`, { timeoutSeconds: 300 });
      if (!fetched.stdout.includes("anchor-workspace")) {
        await this.startImagesOrChecks(b, vid);
        return;
      }
      const run = await sandboxes.exec(vid, `bash ${VERIFY_DIR}/verify.sh --solana-build ${b.source_sha256}`, { detached: true });
      await this.update(b.id, { verify_step: "solana_build", verify_process_id: run.processId ?? null, solana: true });
      await this.verifyStep(b.id, "Building the Solana programs verifiably, in a container, before the checks");
      return;
    }

    if (b.verify_step === "solana_build") {
      if ((await sandboxes.commandStatus(vid, b.verify_process_id!)).running) return;
      // Nothing may outlive the build: every container and every process of the sandbox's user goes before Mynt
      // reads the programs back.
      await sandboxes.exec(vid, "docker ps -aq | xargs -r docker rm -f >/dev/null 2>&1; pkill -KILL -u user >/dev/null 2>&1; true", { timeoutSeconds: 60 }).catch(() => undefined);
      await this.collectPrograms(b, vid);
      // Mynt's scripts and data, written again: nothing from the build phase may have edited them.
      await this.writeVerifier(b, vid);
      await this.startImagesOrChecks({ ...b, solana: true }, vid);
      return;
    }

    if (b.verify_step === "images") {
      if ((await sandboxes.commandStatus(vid, b.verify_process_id!)).running) return;
      // No build container may outlive the stage. The images stay: they are what was scanned and exported.
      await sandboxes.exec(vid, "docker ps -aq | xargs -r docker rm -f >/dev/null 2>&1; true", { timeoutSeconds: 60 }).catch(() => undefined);
      // Mynt's own copy, read back before any of the app's code runs on this machine: every later record is made
      // from it, never from the file left in the sandbox.
      const report = parseJson<ImagesReport>(await sandboxes.readFile(vid, `${VERIFY_DIR}/images.json`).catch(() => null));
      await recordImages(this.db, { build_id: b.id, app_id: b.app_id, source_sha256: b.source_sha256!, report });
      const n = report?.images?.length ?? 0;
      if (report?.exported && !(report.problems ?? []).length) {
        await this.update(b.id, { verify_step: "storing" });
        await this.verifyStep(b.id, `Built ${n} image(s) once from the verified source; storing each by its digest`, { images: (report.images ?? []).map((i) => ({ service: i.service, image_id: i.image_id })) });
        return;
      }
      const why = !report ? "Mynt's image stage wrote no result" : report.applicable === false ? null : (report.problems ?? []).join("; ") || report.coverage || "nothing was exported";
      if (why) await releaseProblem(this.db, b.id, why);
      await this.verifyStep(b.id, why ? `The app's images weren't built and exported, so there is nothing to keep: ${why.slice(0, 400)}` : "The source ships no container image; Mynt signs the release of its source");
      await this.writeVerifier(b, vid);
      await this.startChecks(b, vid, this.checksMessage(b));
      return;
    }

    if (b.verify_step === "storing") {
      // Mynt's server streams each archive out of the sandbox into the image store and hashes it on the way. It runs
      // beside the worker (an archive is hundreds of megabytes), which looks in on each tick. A restart begins it again.
      let job = this.storing.get(b.id);
      if (!job) {
        const store = this.imageStore();
        const release = await getRelease(this.db, b.id);
        const started = { settled: false, error: null as string | null, bytes: 0, images: 0 };
        this.storing.set(b.id, (job = started));
        (async () => {
          if (!store || !release?.images_report) throw new Error("Mynt's image store isn't set up any more");
          const stored = await storeRelease(this.db, store, sandboxes, { build_id: b.id, sandbox_id: vid, report: release.images_report, max_bytes: imageMaxBytes(), fetch: this.releaseFetch });
          started.images = stored.length;
          started.bytes = stored.reduce((sum, i) => sum + i.archive.size, 0);
        })()
          .catch((e) => void (started.error = failureMessage(e)))
          .finally(() => void (started.settled = true));
      }
      if (!job.settled) return;
      this.storing.delete(b.id);
      if (job.error) {
        await releaseProblem(this.db, b.id, `The images couldn't be stored: ${job.error}`);
        await this.verifyStep(b.id, `Mynt couldn't store the build's images, so the build can't be released: ${job.error.slice(0, 400)}`);
      } else {
        const release = await getRelease(this.db, b.id);
        await this.verifyStep(b.id, `Stored ${job.images} image(s) in Mynt's image store, each under the sha256 Mynt took of its archive (${(job.bytes / 1048576).toFixed(0)} MB in all)`, {
          images: release?.images.map((i) => ({ service: i.service, image_digest: i.image_id, archive_sha256: i.archive.sha256, archive_bytes: i.archive.size })) ?? [],
        });
      }
      // Mynt's scripts and data, written again before the app's code runs.
      await this.writeVerifier(b, vid);
      await this.startChecks(b, vid, this.checksMessage(b));
      return;
    }

    if (b.verify_step === "checks") {
      if ((await sandboxes.commandStatus(vid, b.verify_process_id!)).running) return;
      // The tests ran against the programs Mynt hashed; they must still be exactly those bytes.
      const swapped = await this.recheckPrograms(b, vid);
      if (swapped) {
        await sandboxes.stop(vid).catch(() => {});
        await this.retireKey(b);
        await this.update(b.id, { status: "blocked", error: swapped });
        await this.event(b.id, "blocked", swapped);
        return;
      }
      // What produced each check, kept with the build before the sandbox goes.
      const ranRows = ((await sandboxes.readFile(vid, `${VERIFY_DIR}/pipeline.jsonl`).catch(() => null)) ?? "").split("\n").map((l) => parseJson<Record<string, unknown>>(l)).filter((r) => !!r && typeof r.check === "string");
      await this.db.query("UPDATE financial_products.build_runs SET pipeline_runs = $2 WHERE id = $1", [b.id, JSON.stringify(ranRows)]);
      const { audit } = this.config;
      // Build once: the checks are in, so Mynt signs the release (its manifest and provenance) before anyone audits it.
      const signedRelease = await this.signBuildRelease(b, vid);
      if (audit.mode === "none") {
        // No agent audit: the source can't change after Mynt's checks, so decide on their report alone.
        const report = parseJson<{ checks: Check[] }>(await sandboxes.readFile(vid, `${VERIFY_DIR}/report.json`));
        await sandboxes.stop(vid).catch(() => {});
        await this.verifyStep(b.id, "Checks finished; deciding on Mynt's checks (no agent audit configured)");
        await this.decide(b, { report, maxwell: null, unchanged: true, auditRequired: false });
        return;
      }
      // The auditor gets its own copy of the verified source, extracted afresh and read-only, and Mynt keeps the
      // copy's hash itself: what the auditor reads is exactly what ships, and anything it changes in it is caught.
      const copy = await sandboxes.exec(vid, `bash ${VERIFY_DIR}/verify.sh --audit-copy ${b.source_sha256}`, { timeoutSeconds: 300 });
      const tree = copy.stdout.match(/^audit-copy ([0-9a-f]{64})$/m)?.[1];
      if (copy.exitCode !== 0 || !tree) throw new Error(`Couldn't prepare the auditor's copy of the source: ${(copy.stderr || copy.stdout).slice(0, 300)}`);
      const audit_state: AuditState = { attempt: 1, started_at: new Date().toISOString(), tree_sha256: tree, sandbox_base_usd: machineUsd, model_usd_before: 0 };
      // Mynt's own record of the pipeline this source just went through (each check's tool, version, bar and result;
      // each image it built, scanned and listed), put in the auditor's job folder as evidence (pipeline-evidence.ts).
      await writePipelineEvidence(sandboxes, vid, { build_id: b.id, source_sha256: b.source_sha256, solana_check: b.solana_check as Check | null, release: await this.pipelineRelease(signedRelease), release_check: await this.releaseCheck(signedRelease) });
      const processId = await this.launchAudit(b, vid, 1, audit.capUsd);
      await this.update(b.id, { verify_step: "audit", verify_prompt_id: processId, audit_state });
      await this.verifyStep(b.id, `Checks finished; independent Maxwell audit started (${audit.workflows.join(", ")}; up to ${audit.minutes} min)`, {
        model: audit.model,
        cap_usd: audit.capUsd,
      });
      return;
    }

    if (b.verify_step === "audit") {
      const cfg = this.config.audit;
      const st = b.audit_state;
      if (!st || !auditor) {
        // Started by an earlier version of Mynt, without the record this one checks the source against.
        const report = parseJson<{ checks: Check[] }>(await sandboxes.readFile(vid, `${VERIFY_DIR}/report.json`));
        await sandboxes.stop(vid).catch(() => {});
        const reason = "Mynt's audit didn't finish: it was started by an earlier version of Mynt, so its result can't be checked; a build can't ship without a complete audit";
        return this.decide(b, { report, maxwell: null, unchanged: true, auditProblem: { kind: "no_report", detail: "started by an earlier version of Mynt", reason, next_step: AUDIT_NEXT.no_report, retry: false } });
      }
      const timedOut = auditor.running && Date.now() - Date.parse(st.started_at) > cfg.minutes * 60_000;
      const spent = auditModelUsd!;
      const outOfBudget = spent >= cfg.capUsd || auditor.state?.last_subtype === "error_max_budget_usd";
      if (auditor.running && !timedOut && !outOfBudget) return;
      // Out of time or budget: the auditor is ended before Mynt reads its report and re-hashes the source.
      // Its background work goes too, even when its own turn is over: the script's worker and Maxwell's launcher.
      await sandboxes.exec(vid, AUDITOR_KILL, { timeoutSeconds: 30 }).catch(() => undefined);
      const rehash = await sandboxes.exec(vid, `bash ${VERIFY_DIR}/verify.sh --rehash`, { timeoutSeconds: 300 }).catch(() => null);
      const after = rehash?.stdout.match(/^rehash ([0-9a-f]{64})$/m)?.[1];
      const [report, maxwell, changedText] = await Promise.all([
        sandboxes.readFile(vid, `${VERIFY_DIR}/report.json`).then((t) => parseJson<{ checks: Check[] }>(t)),
        sandboxes.readFile(vid, `${VERIFY_DIR}/maxwell.json`).then((t) => parseJson<MaxwellReport>(t)),
        sandboxes.readFile(vid, `${VERIFY_DIR}/changed.txt`).catch(() => null),
      ]);
      const unchanged = !!after && after === st.tree_sha256;
      const changed = after ? (changedText ?? "").split("\n").map((l) => l.trim()).filter(Boolean) : ["(Mynt couldn't re-hash the auditor's copy of the source)"];
      const problem = auditOutcome({ report: maxwell, workflows: cfg.workflows, timedOut, outOfBudget, minutes: cfg.minutes, capUsd: cfg.capUsd, spentUsd: spent, attempt: st.attempt, runner: auditor.state });
      // The sandbox goes next, and with it the only record of a failed audit: keep the agent's own account.
      let run: AuditRun | undefined;
      if (problem) {
        const log = await sandboxes
          .exec(vid, `tail -c 1500 ${AGENT_DIR}/runner.log 2>/dev/null; echo; tail -n 3 ${AGENT_DIR}/agent.jsonl 2>/dev/null | cut -c1-600`, { timeoutSeconds: 30 })
          .then((r) => r.stdout ?? "")
          .catch(() => "");
        const s = auditor.state;
        run = {
          attempt: st.attempt,
          result: timedOut ? `timed out after ${cfg.minutes} min` : outOfBudget ? `out of its US$${cfg.capUsd} budget` : (s?.last_subtype ?? null),
          exit_code: s?.exit_code ?? null,
          error: s?.error ?? null,
          summary: s?.summary?.slice(0, 1500) ?? null,
          log: log.slice(-3000) || null,
          report_written: !!maxwell,
        };
      }
      // Ended without a complete report for no reason of time or budget (it stopped early, or its run broke off):
      // once more, with what's left of its budget. The source must be untouched to try again.
      if (problem?.retry && unchanged) {
        await sandboxes.exec(vid, `rm -f ${VERIFY_DIR}/maxwell.json ${AGENT_DIR}/state.json`, { timeoutSeconds: 30 });
        const next: AuditState = { ...st, attempt: st.attempt + 1, started_at: new Date().toISOString(), model_usd_before: spent };
        const processId = await this.launchAudit(b, vid, next.attempt, cfg.capUsd - spent);
        await this.update(b.id, { verify_prompt_id: processId, audit_state: next });
        await this.verifyStep(
          b.id,
          `Mynt's audit ended without a complete report (${problem.detail}); running it once more (attempt ${next.attempt} of ${AUDIT_ATTEMPTS}, up to ${cfg.minutes} min)`,
          { audit: run },
        );
        return;
      }
      await sandboxes.stop(vid).catch(() => {});
      await this.decide(b, { report, maxwell, unchanged, changed, auditProblem: problem ? { ...problem, run } : null });
    }
  }

  private async writeVerifier(b: Build, vid: string) {
    await this.sandboxes!.writeFile(vid, `${VERIFY_DIR}/verify.sh`, VERIFY_SCRIPT);
    await this.sandboxes!.writeFile(vid, `${VERIFY_DIR}/solana-toolchain.sh`, SOLANA_TOOLCHAIN_SCRIPT);
    await this.sandboxes!.writeFile(vid, `${VERIFY_DIR}/solana-verify.sh`, SOLANA_VERIFY_SCRIPT);
    await this.sandboxes!.writeFile(vid, `${VERIFY_DIR}/solana-crate-allowlist.json`, JSON.stringify(loadCrateAllowlist()));
    await this.sandboxes!.writeFile(vid, `${VERIFY_DIR}/disclosures.json`, JSON.stringify(await this.requiredDisclosures(b)));
  }

  private checksMessage(b: Build) {
    return `Running Mynt's checks: tests, lint and types, secrets, dependencies, SBOM, disclosures${b.solana_check || b.verify_step === "solana_build" ? ", Solana tests" : ""}`;
  }

  /** Whether this Mynt builds once: it has an image store and somewhere to sign. */
  get releasing() {
    return !!this.confidential && !!this.imageStore();
  }

  // On a Mynt that keeps images, they are built first, on their own, before any of the app's code runs on the
  // verification machine (verify.sh --images); otherwise the checks build them as before, to scan them only.
  private async startImagesOrChecks(b: Build, vid: string) {
    if (!this.releasing) return this.startChecks(b, vid, this.checksMessage(b));
    const run = await this.sandboxes!.exec(vid, `bash ${VERIFY_DIR}/verify.sh --images ${b.source_sha256} ${imageMaxBytes()}`, { detached: true });
    await this.update(b.id, { verify_step: "images", verify_process_id: run.processId ?? null });
    await this.verifyStep(b.id, "Building the app's container images once, from the verified source, before any of its code runs on the verification machine");
  }

  private get builderId() {
    return this.config.publicUrl ? `${this.config.publicUrl}${RELEASE_KEY_JSON_PATH}` : "urn:mynt:build-verification";
  }

  /**
   * Signs the build's release once Mynt's checks are in: the manifest of what was stored and the SLSA provenance, in
   * the confidential host. Then cosign checks both in the verification sandbox, with the public key, as anyone outside
   * Mynt would. Never throws: what went wrong is kept on the release, and the `release` check fails with it.
   */
  private async signBuildRelease(b: Build, vid: string): Promise<BuildRelease | null> {
    const host = this.confidential;
    if (!host || !this.imageStore()) return null;
    const release = await getRelease(this.db, b.id);
    if (!release) return null;
    // Images that should have been kept and weren't: nothing to sign (the check says why).
    if (release.images_report?.applicable !== false && !release.stored) return release;
    const sandboxes = this.sandboxes!;
    try {
      const [report, runs] = await Promise.all([
        sandboxes.readFile(vid, `${VERIFY_DIR}/report.json`).then((t) => parseJson<{ checks: Check[] }>(t)),
        sandboxes.readFile(vid, `${VERIFY_DIR}/pipeline.jsonl`).catch(() => null),
      ]);
      const ran = new Map((runs ?? "").split("\n").map((l) => parseJson<{ check: string; tool: string; tool_version: string }>(l)).filter((r): r is { check: string; tool: string; tool_version: string } => !!r?.check).map((r) => [r.check, r]));
      const checks: ReleaseCheck[] = this.ownChecks(b, release, report?.checks ?? []).map((c) => ({ ...c, tool: ran.get(c.name)?.tool || null, tool_version: ran.get(c.name)?.tool_version || null }));
      const signed = await signRelease(this.db, host, {
        build_id: b.id,
        app_id: b.app_id,
        builder_id: this.builderId,
        mynt_version: MYNT_VERSION,
        repository: b.repository,
        branch: b.branch,
        checks,
        tools: { ...VERIFY_TOOLS },
        started_at: b.created_at,
      });
      const key = await releaseKey(host);
      await sandboxes.writeFile(vid, `${VERIFY_RELEASE_DIR}/SHA256SUMS`, signed.manifest!);
      await sandboxes.writeFile(vid, `${VERIFY_RELEASE_DIR}/SHA256SUMS.sig`, signed.manifest_signature!.signature);
      await sandboxes.writeFile(vid, `${VERIFY_RELEASE_DIR}/provenance.dsse.json`, JSON.stringify(signed.provenance));
      await sandboxes.writeFile(vid, `${VERIFY_RELEASE_DIR}/mynt-release-key.pem`, key.pem);
      await sandboxes.exec(vid, `bash ${VERIFY_DIR}/verify.sh --verify-release`, { timeoutSeconds: 600 });
      const check = parseJson<NonNullable<BuildRelease["tool_check"]>>(await sandboxes.readFile(vid, `${VERIFY_DIR}/release-check.json`).catch(() => null));
      await recordToolCheck(this.db, b.id, check ?? { ok: false, detail: "cosign's check of the release wrote no result", tool: "cosign", tool_version: VERIFY_TOOLS.cosign });
      await this.verifyStep(b.id, `Mynt signed the release: a manifest of ${signed.images.length} image archive(s) and a SLSA provenance statement (release key ${key.key_id.slice(0, 12)})`, {
        key_id: key.key_id,
        slsa_build_level: SLSA_BUILD_LEVEL,
        checked_with_cosign: check?.ok ?? false,
      });
    } catch (e) {
      await releaseProblem(this.db, b.id, `Mynt couldn't sign the release: ${failureMessage(e)}`);
    }
    return getRelease(this.db, b.id);
  }

  // The release as the auditor's pipeline record gives it.
  private async pipelineRelease(release: BuildRelease | null): Promise<PipelineRelease | null> {
    if (!release || !this.confidential) return null;
    const key = await releaseKey(this.confidential);
    const m = await this.confidential.measurements();
    return {
      release,
      verdict: release.manifest ? verifyRelease(release, key) : null,
      public_key_url: this.config.publicUrl ? `${this.config.publicUrl}${RELEASE_KEY_PATH}` : null,
      key_held_by: m.attested ? `Mynt's confidential service (${m.host}), in attested hardware` : "Mynt's own server process (the local confidential host); the key never enters a sandbox, and nothing about where it lives is attested",
    };
  }

  // Mynt's own rows in place of the checks' report where the app's code could have rewritten the source of one:
  // solana_build (taken when the Solana build ended) and, on a Mynt that keeps images, image_scan and the images'
  // part of sbom (taken when the image stage ended, before the app's code ran on the machine).
  private ownChecks(b: Build, release: BuildRelease | null, checks: Check[]): Check[] {
    const rows = this.withSolanaBuild(b, checks);
    const own = release?.images_report;
    if (!own?.check) return rows;
    return rows.map((c) => {
      if (c.name === "image_scan") return { name: "image_scan", status: own.check!.status, detail: own.check!.detail.slice(-1500) };
      if (c.name === "sbom" && own.sbom && !own.sbom.ok && c.status !== "fail") return { name: "sbom", status: "fail" as const, detail: `no SBOM for ${own.sbom.missing.join(", ")}` };
      return c;
    });
  }

  // The `release` check: on a Mynt that keeps images, a build ships only if its images were built once, stored by
  // digest and signed, with a signed provenance, and both signatures check out (Mynt's own verification and cosign's).
  private async releaseCheck(release: BuildRelease | null): Promise<Check | null> {
    if (!this.releasing) return null;
    const name = "release";
    if (!release) return { name, status: "fail", detail: "Mynt's image stage didn't run for this build, so nothing was built once, stored or signed" };
    const none = release.images_report?.applicable === false;
    if (!none && !release.stored) return { name, status: "fail", detail: (release.problem ?? "The build's images weren't exported, so there is nothing to keep and sign").slice(0, 1500) };
    if (!release.manifest) return { name, status: "fail", detail: (release.problem ?? "Mynt didn't sign the release").slice(0, 1500) };
    const key = await releaseKey(this.confidential!);
    const verdict = verifyRelease(release, key);
    if (!verdict.ok) return { name, status: "fail", detail: `The release doesn't verify with Mynt's release key: ${verdict.problems.join("; ")}`.slice(0, 1500) };
    if (!release.tool_check?.ok) return { name, status: "fail", detail: (release.tool_check?.detail ?? "cosign didn't check the release").slice(0, 1500) };
    const what = none ? "The build ships no container image; Mynt signed the release of its source" : `${release.images.length} image(s) built once, stored by the sha256 of their archives (${release.images.map((i) => `${i.service} ${i.archive.sha256.slice(0, 12)}`).join(", ")}) and listed in a manifest Mynt signed`;
    return { name, status: "pass", detail: `${what} (release key ${key.key_id.slice(0, 12)}); signed SLSA provenance v1, Build L${SLSA_BUILD_LEVEL}; ${release.tool_check.detail}`.slice(0, 1500) };
  }

  /**
   * The pipeline record of a build that has ended, for its production code review: written from what Mynt kept when it
   * verified the build (each check and its result, what produced it, the images and their scans, the signed release),
   * into the reviewer's job folder in sandbox `sid`. The release's signed files are put where the record says they
   * are, and each image's SBOM is fetched from the image store and checked against its sha256. Nothing runs again.
   * Null when Mynt kept no results for the build (it was verified before it kept them). `workspace`: the
   * reviewer's workspace (the build audit's, or the staging review's own).
   */
  async writeStoredPipelineEvidence(buildId: string, sid: string, workspace = "build-audit"): Promise<boolean> {
    const sandboxes = this.sandboxes;
    const row = (await this.db.query("SELECT id::text AS id, source_sha256, readiness, pipeline_runs, finished_at, updated_at FROM financial_products.build_runs WHERE id::text = $1", [buildId])).rows[0] as Row | undefined;
    const checks = (typeof row?.readiness === "string" ? parseJson<Check[]>(row.readiness) : (row?.readiness as Check[] | null)) ?? null;
    if (!sandboxes || !row || !Array.isArray(checks) || !checks.length) return false;
    const runs = ((typeof row.pipeline_runs === "string" ? parseJson<unknown[]>(row.pipeline_runs) : (row.pipeline_runs as unknown[] | null)) ?? []) as Parameters<typeof storedPipelineEvidence>[0]["runs"];
    const release = await getRelease(this.db, buildId);
    const store = this.imageStore();
    // Each image's SBOM, from the image store into the reviewer's sandbox, kept only if it is the one on record.
    const sboms: Record<string, string> = {};
    if (release && store && !release.collected_at) {
      for (const i of release.images) {
        if (!i.sbom?.key) continue;
        const path = `${VERIFY_DIR}/sbom-images/${i.name}.cdx.json`;
        const url = await store.downloadUrl(i.sbom.key, 600);
        const got = await sandboxes
          .exec(sid, `mkdir -p ${VERIFY_DIR}/sbom-images && curl -fsSL '${url}' -o ${path} && [ "$(sha256sum ${path} | cut -d' ' -f1)" = "${i.sbom.sha256}" ] && echo kept || rm -f ${path}`, { timeoutSeconds: 120 })
          .catch(() => null);
        if (got && /^kept$/m.test(got.stdout)) sboms[i.service] = path;
      }
    }
    let pipelineRelease: PipelineRelease | null = null;
    if (release?.manifest && this.confidential) {
      pipelineRelease = await this.pipelineRelease(release);
      const key = await releaseKey(this.confidential);
      await sandboxes.writeFile(sid, `${VERIFY_RELEASE_DIR}/SHA256SUMS`, release.manifest);
      await sandboxes.writeFile(sid, `${VERIFY_RELEASE_DIR}/SHA256SUMS.sig`, release.manifest_signature?.signature ?? "");
      await sandboxes.writeFile(sid, `${VERIFY_RELEASE_DIR}/provenance.dsse.json`, JSON.stringify(release.provenance));
      if (release.summary) await sandboxes.writeFile(sid, `${VERIFY_RELEASE_DIR}/verification-summary.dsse.json`, JSON.stringify(release.summary));
      await sandboxes.writeFile(sid, `${VERIFY_RELEASE_DIR}/mynt-release-key.pem`, key.pem);
    }
    const evidence = storedPipelineEvidence({
      build_id: buildId,
      source_sha256: (row.source_sha256 as string | null) ?? null,
      checks,
      runs,
      images: release?.images_report ?? null,
      release: pipelineRelease,
      verified_at: iso(row.finished_at ?? row.updated_at)!,
      sbom_paths: sboms,
    });
    await sandboxes.writeFile(sid, `${workspaceCwd(workspace)}/${PIPELINE_EVIDENCE_PATH}`, JSON.stringify(evidence, null, 2));
    return true;
  }

  /** A build's release as its developer sees it, or null when Mynt kept nothing for it. */
  async releaseOf(buildId: string) {
    const release = await getRelease(this.db, buildId);
    if (!release) return null;
    const key = this.confidential ? await releaseKey(this.confidential).catch(() => null) : storedKey(release);
    return { ...releaseView(release, key), slsa_build_level_3_missing: SLSA_BUILD_LEVEL_3_MISSING };
  }

  /** The release's own documents, for anyone who wants to check them without Mynt: what get_build_release returns. */
  async releaseDocuments(buildId: string) {
    const release = await getRelease(this.db, buildId);
    if (!release?.manifest) return null;
    const key = this.confidential ? await releaseKey(this.confidential).catch(() => null) : storedKey(release);
    const store = this.imageStore();
    const sboms: { service: string; url: string; expires_in_seconds: number }[] = [];
    if (store && !release.collected_at) for (const i of release.images) if (i.sbom?.key) sboms.push({ service: i.service, url: await store.downloadUrl(i.sbom.key, 600), expires_in_seconds: 600 });
    return {
      manifest: { file: "SHA256SUMS", text: release.manifest, signature_file: "SHA256SUMS.sig", signature: release.manifest_signature?.signature ?? null },
      provenance: { file: "provenance.dsse.json", envelope: release.provenance },
      verification_summary: release.summary ? { file: "verification-summary.dsse.json", envelope: release.summary } : null,
      public_key: key ? { key_id: key.key_id, pem: key.pem, published_at: this.config.publicUrl ? `${this.config.publicUrl}${RELEASE_KEY_PATH}` : null } : null,
      sboms,
      verify: [
        "cosign verify-blob --key mynt-release-key.pem --signature SHA256SUMS.sig --insecure-ignore-tlog=true SHA256SUMS",
        "cosign verify-blob-attestation --key mynt-release-key.pem --signature provenance.dsse.json --type slsaprovenance1 --insecure-ignore-tlog=true <image archive>",
      ],
    };
  }

  private async startChecks(b: Build, vid: string, message: string) {
    const run = await this.sandboxes!.exec(vid, `bash ${VERIFY_DIR}/verify.sh '${b.source_url}' ${b.source_sha256}`, { detached: true });
    await this.update(b.id, { verify_step: "checks", verify_process_id: run.processId ?? null });
    await this.verifyStep(b.id, message);
  }

  // solana_build is Mynt's own record, taken when the build phase ended; a row of that name in the checks' report
  // (written while the app's code ran) is never trusted.
  private withSolanaBuild(b: Build, checks: Check[]): Check[] {
    const rest = checks.filter((c) => c.name !== "solana_build");
    return b.solana_check ? [b.solana_check as Check, ...rest] : rest;
  }

  // Every program Mynt's verification built (programs.json, written by solana-verify.sh), read back in chunks and
  // handed to the program registry, which hashes the bytes itself.
  private async collectPrograms(b: Build, vid: string) {
    const built = (await this.sandboxes!.readFile(vid, `${VERIFY_DIR}/solana/checks.jsonl`)) ?? "";
    const row = built.split("\n").map((l) => parseJson<Check>(l)).find((c) => c?.name === "solana_build");
    const record = async (c: Check) => this.update(b.id, { solana_check: { name: "solana_build", status: c.status, detail: (c.detail ?? "").slice(0, 1500) } });
    await record(row ?? { name: "solana_build", status: "fail", detail: "Mynt's Solana build didn't finish" });
    if (!this.solana) return;
    type K = "sources" | "deps" | "idl" | "depinfo";
    type Kept = { [k in K]?: string } & { [k in `${K}_size`]?: number } & { [k in `${K}_sha256`]?: string };
    const listed = parseJson<({ name: string; size: number; sha256: string; declared_id: string | null; cargo_lock_sha256?: string | null } & Kept)[]>(
      await this.sandboxes!.readFile(vid, `${VERIFY_DIR}/solana/programs.json`),
    );
    if (!listed?.length) return;
    const artifacts = [];
    const refused: string[] = [];
    // Only ever a regular file, never through a link (which could point anywhere on the machine): checked in the
    // same command as each read.
    const readBack = async (path: string, size: number) => {
      const chunks: Buffer[] = [];
      for (let offset = 0; offset < size; offset += 192 * 1024) {
        const r = await this.sandboxes!.exec(vid, `[ -f ${path} ] && [ ! -L ${path} ] && tail -c +${offset + 1} ${path} | head -c ${192 * 1024} | base64 -w0`, { timeoutSeconds: 60 });
        if (r.exitCode !== 0) return null;
        chunks.push(Buffer.from(r.stdout.trim(), "base64"));
      }
      const data = Buffer.concat(chunks);
      return data.length === size ? data : null;
    };
    // A JSON file the build run kept beside a program (its workspace's source, its dependencies, its IDL), hashed
    // here by Mynt and kept only if it matches what the build recorded. Shared files are read once.
    const cache = new Map<string, { sha256: string; json: unknown } | null>();
    const keptJson = async (p: Kept, key: K, max: number) => {
      const file = p[key];
      const size = p[`${key}_size`];
      const sha = p[`${key}_sha256`];
      if (!file || !/^[A-Za-z0-9_-]+(\.[A-Za-z0-9_-]+)*\.json$/.test(file) || !size || size > max || !/^[0-9a-f]{64}$/.test(sha ?? "")) return null;
      if (!cache.has(file)) {
        const raw = await readBack(`${VERIFY_DIR}/solana/${file}`, size);
        const got = raw ? createHash("sha256").update(raw).digest("hex") : null;
        cache.set(file, raw && got === sha ? { sha256: got!, json: parseJson<unknown>(raw.toString("utf8")) } : null);
      }
      return cache.get(file) ?? null;
    };
    for (const p of listed) {
      if (!/^[a-z0-9_]+$/.test(p.name) || !(p.size > 0 && p.size <= MAX_PROGRAM_BYTES)) continue;
      const program = await readBack(`${VERIFY_DIR}/solana/${p.name}.so`, p.size);
      if (!program || !program.subarray(0, 4).equals(ELF_MAGIC)) {
        refused.push(p.name);
        continue;
      }
      const src = await keptJson(p, "sources", MAX_SOURCES_BYTES);
      const bundle = src?.json as { files?: Record<string, string>; binary?: Record<string, string>; links?: Record<string, string> } | null;
      const deps = await keptJson(p, "deps", MAX_SOURCES_BYTES);
      // What the compiler read (rustc's dep-info) and the build container's copies' hashes.
      const depinfo = await keptJson(p, "depinfo", MAX_SOURCES_BYTES);
      // The IDL Mynt built in its own offline container, after the program was out. (The test run's IDL, built on the
      // host by the workspace's own code, is recorded later only to name events.)
      const idl = await keptJson(p, "idl", 2 * 1024 * 1024);
      artifacts.push({
        name: p.name,
        declared_id: p.declared_id ?? null,
        sha256: p.sha256,
        reported_sha256: p.sha256,
        cargo_lock_sha256: p.cargo_lock_sha256 ?? null,
        toolchain: b.solana_toolchain ?? toolchainRecord(),
        size: p.size,
        program: new Uint8Array(program),
        idl: idl?.json ?? null,
        idl_source: idl?.json ? ("build" as const) : null,
        sources: bundle && typeof bundle.files === "object" ? { sha256: src!.sha256, files: bundle.files, binary: bundle.binary ?? {}, links: bundle.links ?? {} } : null,
        deps: deps?.json && typeof deps.json === "object" ? { sha256: deps.sha256, data: deps.json } : null,
        depinfo: depinfo?.json && typeof depinfo.json === "object" ? { sha256: depinfo.sha256, data: depinfo.json } : null,
      });
    }
    const kept = await this.solana.recordArtifacts(b.id, artifacts);
    if (refused.length) await record({ name: "solana_build", status: "fail", detail: `not a regular ELF program file of the size its build reported: ${refused.join(", ")}` });
    else if (kept.length < listed.length) await record({ name: "solana_build", status: "fail", detail: "a program Mynt read back didn't match the hash its build reported" });
    await this.verifyStep(b.id, `Mynt built ${kept.length} Solana program(s) for deploys: ${kept.join(", ") || "none matched their hash"}`, {
      programs: listed.map((p) => ({ name: p.name, sha256: p.sha256, declared_id: p.declared_id, cargo_lock_sha256: p.cargo_lock_sha256 ?? null })),
    });
  }

  // After the tests: every copy of each program Mynt read back (its own copy, and the one the tests loaded) must
  // still hash as it did. Returns why not, or null.
  private async recheckPrograms(b: Build, vid: string): Promise<string | null> {
    if (!this.solana) return null;
    const kept = await this.solana.artifacts(b.id);
    for (const a of kept) {
      if (!/^[a-z0-9_]+$/.test(a.name)) continue;
      const r = await this.sandboxes!.exec(
        vid,
        `cd ${VERIFY_APP} && for f in ${VERIFY_DIR}/solana/${a.name}.so $(find . -path '*/node_modules' -prune -o -path '*/target/deploy/${a.name}.so' -print); do python3 -c 'import hashlib,sys; print(hashlib.sha256(open(sys.argv[1],"rb").read().rstrip(b"\\0")).hexdigest())' "$f" 2>/dev/null || echo missing; done`,
        { timeoutSeconds: 120 },
      );
      const hashes = r.stdout.split("\n").map((l) => l.trim()).filter(Boolean);
      if (r.exitCode !== 0 || !hashes.length || hashes.some((h) => h !== a.sha256))
        return `The Solana program ${a.name} changed after Mynt built it (its tests didn't run against the bytes Mynt hashed); the result can't be trusted`;
      const idl = parseJson<unknown>(await this.sandboxes!.readFile(vid, `${VERIFY_DIR}/solana/${a.name}.idl.json`));
      if (idl) await this.solana.recordIdl(b.id, a.name, idl);
    }
    return null;
  }

  // Ship only what Mynt itself verified: the source unchanged through the audit, no critical or high
  // findings, every check passing, and a pushed branch identical to the verified source.
  private async decide(
    b: Build,
    v: {
      report: { checks: Check[] } | null;
      maxwell: MaxwellReport | null;
      unchanged: boolean;
      changed?: string[];
      // Why the audit doesn't count (null: it's complete); unused when no audit is configured (auditRequired false).
      auditProblem?: (AuditProblem & { run?: AuditRun }) | null;
      auditRequired?: boolean;
    },
  ) {
    const sandboxes = this.sandboxes!;
    const counts = v.maxwell?.counts ?? {};
    const serious = (counts.critical ?? 0) + (counts.high ?? 0);
    const release = this.releasing ? await getRelease(this.db, b.id) : null;
    const releaseRow = await this.releaseCheck(release);
    const checks = [...this.ownChecks(b, release, v.report?.checks ?? []), ...(releaseRow ? [releaseRow] : [])];
    await this.update(b.id, { maxwell: v.maxwell ?? null, readiness: checks });
    const end = async (status: BuildStatus, error: string, data: unknown = {}, next_step: string | null = null) => {
      await this.retireKey(b);
      // It didn't ship, so no branch of it is verified: Mynt keeps the source package it verified, for continue_from.
      if (b.sandbox_id && b.source_sha256) {
        const k = await keepSource(this.db, sandboxes, { build_id: b.id, sandbox_id: b.sandbox_id, path: `${OUT}/app.tgz`, sha256: b.source_sha256 });
        if (k.kept) await this.event(b.id, "verifying", `Mynt kept this build's source until ${k.kept.kept_until.slice(0, 10)}: a new build with continue_from starts from it`, { source_sha256: k.kept.sha256, kept_until: k.kept.kept_until });
      }
      await this.update(b.id, { status, error, next_step });
      await this.event(b.id, status, error, data);
    };
    if (!v.report) return end("failed", "Verification didn't produce a report", {}, "Start a new build with continue_from this build to verify it again; Mynt's own checks didn't report, which isn't about your code.");
    if (!v.unchanged) {
      const files = v.changed?.length ? `: ${v.changed.slice(0, 5).join(", ")}${v.changed.length > 5 ? ", …" : ""}` : "";
      return end("blocked", `The source changed during the audit${files}; the result can't be trusted`, { changed: v.changed ?? [] }, AUDIT_NEXT.changed);
    }
    if (v.auditRequired !== false) {
      const p = v.auditProblem ?? (v.maxwell ? null : { kind: "no_report" as const, detail: "no report", reason: "Mynt's audit didn't finish: no report; a build can't ship without a complete audit", next_step: AUDIT_NEXT.no_report, retry: false });
      if (p) return end("blocked", p.reason, { audit: v.auditProblem?.run ?? null, audit_problem: p.kind }, p.next_step);
    }
    if (serious > 0) return end("blocked", securityGateMessage(v.maxwell!), counts, AUDIT_NEXT.findings);
    const failed = checks.filter((c) => c.status === "fail");
    if (failed.length) return end("failed", notReadyMessage(failed), failed, "Fix what the failed checks found, then start a new build with continue_from this build; Mynt runs every check again.");

    let commit: string | null = null;
    let pr: string | null = null;
    if (b.repository && b.branch && this.repos) {
      // The branch the agent pushed must be exactly the source Mynt verified.
      const head = await sandboxes.exec(
        b.sandbox_id!,
        `cd ${WORKSPACE} && test -z "$(git status --porcelain)" && git fetch -q origin ${b.branch} && test "$(git rev-parse HEAD)" = "$(git rev-parse FETCH_HEAD)" && git rev-parse HEAD`,
        { timeoutSeconds: 120 },
      );
      commit = head.stdout.trim();
      if (head.exitCode !== 0 || !/^[0-9a-f]{40}$/.test(commit)) return end("blocked", "The pushed branch doesn't match the verified source");
      // The connection may have been rejected, or its push access gone (checked with GitHub again, as before any token),
      // while the build ran: no pull request through it then. The verified work stays on its branch.
      let refusal: string | null = null;
      try {
        await this.requireApprovedConnection(b.developer_id, b.repository);
      } catch (e) {
        refusal = (e as Error).message;
      }
      if (refusal) {
        const approval = await connectionApproval(this.db, b.developer_id, b.repository);
        return end(
          "blocked",
          approval === REJECTED
            ? `An admin rejected access to ${b.repository} while the build ran; no pull request was opened`
            : `${refusal.startsWith("Waiting for an admin") ? `Waiting for an admin to approve access to ${b.repository}` : refusal}; no pull request was opened (the verified work is on branch ${b.branch})`,
        );
      }
      const installation = await this.installation(b.developer_id, b.repository);
      pr = await this.repos.openPullRequest(b.repository, installation!, {
        head: b.branch,
        title: `Mynt build: ${b.goal.slice(0, 72)}`,
        body: prBody(b, checks, counts),
      });
    }
    // Verified: Mynt signs its verification summary. Only a release with one can be hosted from the image store.
    if (releaseRow && this.confidential) {
      try {
        const audit = v.auditRequired === false ? "none configured: shipped on Mynt's own checks" : `passed: critical ${counts.critical ?? 0}, high ${counts.high ?? 0}, medium ${counts.medium ?? 0}, low ${counts.low ?? 0}`;
        await finaliseRelease(this.db, this.confidential, { build_id: b.id, builder_id: this.builderId, mynt_version: MYNT_VERSION, audit });
      } catch (e) {
        return end("failed", `Mynt couldn't sign the release's verification summary: ${failureMessage(e)}`, {}, "Start a new build with continue_from this build to verify it again; the signing isn't about your code.");
      }
    }
    const advisory = b.agent_report as AgentResult | null;
    let preview: string | null = null;
    if (advisory?.preview?.port) preview = (await sandboxes.host(b.sandbox_id!, advisory.preview.port)).url;
    await this.update(b.id, { status: "succeeded", preview_url: preview, pr_url: pr, commit_sha: commit, phase_message: "Verified" });
    await this.event(b.id, "succeeded", "Verified by Mynt and shipped", { preview_url: preview, pr_url: pr, maxwell: counts });
  }

  // Every required disclosure of the app's products, for the verifier to find in the source.
  private async requiredDisclosures(b: Build) {
    if (!b.app_id) return [];
    const app = await this.store.getApp(b.app_id);
    const out: { product_id: string; text: string }[] = [];
    for (const id of app?.product_ids ?? []) {
      const record = await this.store.getProduct(id);
      for (const text of record?.build_terms?.required_disclosures ?? []) out.push({ product_id: id, text });
    }
    return out;
  }

  // What the agent builds against: the app, its products and their terms.
  // The contract of a service's one service type, and where the job keeps it. Null for an app.
  private async serviceContract(b: Build) {
    const app = b.app_id ? await this.store.getApp(b.app_id) : undefined;
    const o = app?.kind === "service" ? await offeringOfService(this.store, app.id) : undefined;
    const t = o ? await serviceType(this.store.db, o.region, o.service_type) : undefined;
    return t ? { path: `job/service-contracts/${t.key}.json`, contract: serviceTypeContract(t) } : null;
  }

  private async spec(b: Build) {
    const service = await this.serviceContract(b);
    const app = b.app_id ? await this.store.getApp(b.app_id) : undefined;
    const developer = await this.store.getUser(b.developer_id);
    const products = [];
    // A product in staging is for sandbox builds only: an app not in production gets it, marked as such.
    const sandbox = app ? !(await isProduction(this.store.db, app.id)) : true;
    for (const id of app?.product_ids ?? []) {
      const record = await this.store.getProduct(id);
      if (!record || !developer || !buildableIn(record, sandbox)) continue;
      const access = await accessStatus(this.store, developer, record, app?.id ?? null);
      products.push({ ...record.product, version: record.version, stage: productStage(record), build_terms: record.build_terms, access: access.via });
    }
    return {
      // The security audit (Maxwell) runs once, in Mynt's own verification; the coding agent doesn't get it.
      // mode "session": see CLAUDE.md's "Session mode". base: the earlier build's pushed branch (and its verified
      // commit, when it shipped) to start from instead of the default branch.
      build: {
        id: b.id,
        repository: b.repository,
        branch: b.branch,
        mode: b.mode,
        // Mynt's own repository for this app: it starts with only a README.
        managed_repository: this.isManaged(b.repository),
        // Or, for an earlier build with no verified branch, its kept source, which Mynt unpacks before the agents start.
        base: b.base_branch ? { branch: b.base_branch, commit_sha: b.base_commit, build_id: b.continued_from } : b.continued_from ? { source: "~/workspace/app", build_id: b.continued_from, why_it_stopped: (await this.get(b.continued_from))?.error ?? null } : null,
      },
      goal: b.goal,
      // The app kind to start from: CLAUDE.md has the agent read templates/kinds/<kind>.json and scaffold with --kind.
      kind: b.kind,
      app: app ?? null,
      // A service (CLAUDE.md, "Services"): scaffold with --service and the contract file, not an app's screens.
      ...(service ? { service: { service_type: service.contract.service_type.key, region: service.contract.service_type.region, name: service.contract.service_type.name, contract: service.path, endpoint_path: service.contract.endpoint.app_path } } : {}),
      products,
      mynt_api: this.config.publicUrl ? `${this.config.publicUrl}/v1` : null,
      ...(b.solana
        ? {
            solana: {
              programs: app && this.solana ? await this.solana.programsForApp(app.id) : [],
              toolchain: {
                agave: SOLANA_TOOLCHAIN.agave.version,
                anchor: SOLANA_TOOLCHAIN.anchor.version,
                anchor_ts: SOLANA_TOOLCHAIN.anchorTs.version,
                rust: SOLANA_TOOLCHAIN.rust.version,
                env: "~/.mynt-solana/env",
                docs: "docs/solana/README.md",
              },
            },
          }
        : {}),
    };
  }

  // An app workspace's job files (app-workspaces.ts), written before each of its turns: the same build.json, SDK and
  // service contract a build of the app gets, fresh each turn (the app's products may have changed), with mode
  // "workspace" (CLAUDE.md's "Workspace mode": Mynt has the tree checked out, and saves and ships it).
  async workspaceJobFiles(developer: User, appId: string, o: { conversation_id: string; repository: string | null; branch: string | null; solana: boolean }) {
    const b = {
      id: o.conversation_id,
      developer_id: developer.id,
      app_id: appId,
      repository: o.repository,
      branch: o.branch,
      mode: "session",
      goal: "",
      kind: null,
      solana: o.solana,
      base_branch: null,
      base_commit: null,
      continued_from: null,
    } as unknown as Build;
    const spec = await this.spec(b);
    const { goal: _goal, ...rest } = spec;
    const files: Record<string, string> = {
      "job/build.json": JSON.stringify({ ...rest, build: { ...spec.build, mode: "workspace", base: null, workspace: "~/workspace/app" } }, null, 2),
    };
    for (const file of await this.sdkFiles(b)) files[`job/sdk/${file.path}`] = file.content;
    const contract = await this.serviceContract(b);
    if (contract) files[contract.path] = JSON.stringify(contract.contract, null, 2);
    return files;
  }

  // A typed SDK for the app's products, generated fresh for this build.
  private async sdkFiles(b: Build) {
    if (!b.app_id) return [];
    const app = await this.store.getApp(b.app_id);
    const developer = await this.store.getUser(b.developer_id);
    if (!app || !developer) return [];
    const products: SdkProduct[] = [];
    const sandbox = !(await isProduction(this.store.db, app.id));
    for (const id of app.product_ids) {
      const record = await this.store.getProduct(id);
      if (!record || !buildableIn(record, sandbox)) continue;
      if (!(await accessStatus(this.store, developer, record, app.id)).granted) continue;
      products.push({ record, issuer: (await productEntity(this.store, record))?.name ?? null });
    }
    if (products.length === 0) return [];
    return generateSdk({
      name: app.name,
      version: "0.0.0",
      languages: [...SDK_LANGUAGES], // every stack the app may need: server, web, mobile
      baseUrl: this.config.publicUrl || "https://mynt.example.com",
      products,
    });
  }

}

interface Check {
  name: string;
  status: "pass" | "fail" | "warn";
  detail?: string;
}

function prBody(b: Build, checks: Check[], counts: Record<string, number>) {
  const row = (c: Check) => `| ${c.name} | ${c.status} |`;
  return [
    `Built by a Mynt coding agent and **verified by Mynt** in a clean sandbox.`,
    "",
    `**Goal:** ${b.goal}`,
    "",
    `**Maxwell (independent audit):** critical ${counts.critical ?? 0}, high ${counts.high ?? 0}, medium ${counts.medium ?? 0}, low ${counts.low ?? 0}`,
    "",
    "| Check | Result |",
    "| --- | --- |",
    ...checks.map(row),
    "",
    `Mynt build \`${b.id}\` · source sha256 \`${b.source_sha256}\``,
  ].join("\n");
}

interface AgentResult {
  maxwell?: { counts?: Record<string, number>; findings?: unknown[]; report_path?: string; summary?: string };
  readiness?: { name: string; status: "pass" | "fail" | "warn"; detail?: string }[];
  preview?: { port?: number };
  push?: { branch?: string; commit?: string; pr_url?: string };
  notes?: string;
}

const parseJson = <T>(text: string | null): T | null => {
  if (!text) return null;
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
};

// ---- tools ----

const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });
const fail = (error: string) => ({ ...json({ error }), isError: true });

// A build as developers see it: what they need to follow and use it, never Mynt's internals (sandbox and
// process ids, the app's sandbox key id, verification steps) nor the signed source link or the agent's own
// report. sandbox_open_until says until when a sandbox reopened on the build's branch stays up.
// Why a build isn't production-ready, in words a developer can act on: each failed check with the start of its
// detail (what the check found, written by Mynt's verifier), scrubbed as everything shown is.
export function notReadyMessage(failed: Pick<Check, "name" | "detail">[]) {
  const one = (c: Pick<Check, "name" | "detail">) => {
    const detail = redact((c.detail ?? "").replace(/\s+/g, " ").trim());
    return detail ? `${c.name} (${detail.length > 200 ? `${detail.slice(0, 199)}…` : detail})` : c.name;
  };
  return `Not production-ready: ${failed.map(one).join("; ")}`;
}

// ---- Mynt's audit: its report, and why one doesn't count ----

// The report the auditor writes (workspaces/build-audit/CLAUDE.md): it writes it as it goes, with `complete` true
// only in its last write, once every workflow it was given has run and its findings are in.
export type MaxwellReport = NonNullable<AgentResult["maxwell"]> & {
  complete?: boolean;
  workflows_run?: unknown[];
  // Each workflow that didn't finish, with why. The audit's script (workspaces/build-audit/scripts/audit.mjs) also
  // gives the kind of reason: "time", "budget", "tool" (Maxwell itself is broken or misconfigured), "stalled" (its
  // run stopped making model calls and was ended), "failed" (its run ended in an error) or "pending" (not finished
  // when the auditor's turn ended).
  skipped?: unknown[];
  // Maxwell couldn't be used at all (its commit fails its own checks, it couldn't be fetched or installed).
  tool_problem?: string;
  // The model provider refused the work in some of Maxwell's runs (its usage-policy safeguards).
  model_refusal?: { workflows?: string[]; count?: number; category?: string | null; request_ids?: string[] };
};

export type AuditProblem = {
  kind: "time" | "budget" | "tool" | "refused" | "stalled" | "no_report" | "incomplete";
  detail: string; // what happened, briefly (for the timeline)
  reason: string; // the build's error
  next_step: string; // what to do about it
  // Worth a second attempt: not a matter of time, budget or a broken tool (those end the same way again), and with
  // enough of the audit's budget left that a whole second run could do better than the first.
  retry: boolean;
};

// What to do, by what stopped the build. The audit's time and budget are Mynt's settings, not the build's cap.
export const AUDIT_NEXT = {
  time:
    "Nothing in your code needs changing for this. The time limit is Mynt's setting, and verifying again is likely to end the same way until it changes: a Mynt admin must raise BUILD_AUDIT_MINUTES or run fewer workflows (BUILD_AUDIT_WORKFLOWS). Then start a new build with continue_from this build to verify it again.",
  budget:
    "Nothing in your code needs changing for this, and it didn't come out of your cap. The budget is Mynt's setting, and verifying again is likely to end the same way until it changes: a Mynt admin must raise BUILD_AUDIT_CAP_USD or run fewer workflows (BUILD_AUDIT_WORKFLOWS). Then start a new build with continue_from this build to verify it again.",
  tool:
    "Nothing in your code needs changing for this, and verifying again won't help until it's fixed: a Mynt admin must put right what the message names. Most often that is BUILD_MAXWELL_COMMIT (set it to a Maxwell commit whose own checks pass) or BUILD_AUDIT_WORKFLOWS (it names a workflow that commit doesn't have). Then start a new build with continue_from this build.",
  refused:
    "Nothing in your code needs changing for this, and verifying again will be refused again: the model provider's safeguards declined the audit's security review. A Mynt admin must choose one: get the provider's approval for security work on Mynt's account, run the audit on a model the provider allows it on (BUILD_AUDIT_MODEL), or leave the refused workflow out of BUILD_AUDIT_WORKFLOWS. The request id on this build's timeline is what the provider will ask for. Then start a new build with continue_from this build.",
  stalled:
    "Nothing in your code needs changing for this: Maxwell's run stopped making progress in Mynt's verification sandbox and was ended. Start a new build with continue_from this build to verify it again. If it happens again, a Mynt admin should read the auditor's account on this build's timeline: the model provider or Mynt's agent proxy may be failing, or the workflow needs something the sandbox lacks (leave it out of BUILD_AUDIT_WORKFLOWS until it's there).",
  no_report:
    "Nothing in your code needs changing for this: start a new build with continue_from this build to verify it again. If it happens again, Mynt's admins can read the auditor's own account on this build's timeline.",
  incomplete:
    "Start a new build with continue_from this build to verify it again. If the same workflows are skipped again, Mynt's admins can make them runnable in the verification sandbox or leave them out of BUILD_AUDIT_WORKFLOWS.",
  changed:
    "The auditor reads a read-only copy of your source, so something in the verification sandbox wrote to it: start a new build with continue_from this build to verify it again. If the same files change again, tell Mynt's admins; they're named on this build's timeline.",
  findings: "Fix these findings in your app, then start a new build with continue_from this build; Mynt audits it again.",
} as const;

// Ends the auditor: its runner and the Claude Code it drives, and the workflows its script started in the
// background (the script's worker, Maxwell's launcher and the Claude Code that runs). The bracket keeps pkill's
// pattern from matching the shell that runs it.
export const AUDITOR_KILL = `pkill -KILL -f '${AGENT_DIR}/[r]unner.mjs'; pkill -KILL -f 'scripts/[a]udit.mjs'; pkill -KILL -f '[r]un-headless.mjs'; pkill -KILL -f '[.]mynt-claude/node_modules'; true`;

// A model refusal as Claude Code reports it ("API Error: <model> can't help with this. Start a new session to
// continue. Learn more: …/legal/aup Details: `[cyber]` Request ID: req_…"): the provider's safeguards declined the
// request. The session then ends as a "success" with that as its last message, so it is read from the text.
export function modelRefusal(text: string | null | undefined): { category: string | null; request_id: string | null } | null {
  const m = /API Error:[^\n]{0,200}?(?:can['’]t help with this|legal\/aup)[^\n]{0,400}/.exec(text ?? "");
  if (!m) return null;
  return { category: /Details:\s*`?\[([a-z_ -]{1,40})\]/i.exec(m[0])?.[1] ?? null, request_id: /Request ID:\s*(req_[A-Za-z0-9_-]+)/.exec(m[0])?.[1] ?? null };
}

const asWorkflow = (s: unknown) => (typeof s === "string" ? s : s && typeof s === "object" && typeof (s as { workflow?: unknown }).workflow === "string" ? (s as { workflow: string }).workflow : null);
const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

// Why an audit's report doesn't count, or null when it does: it exists, says it's complete, has counts, and ran
// every workflow it was given. A missing or partial report never counts as a pass, however the auditor ended.
export function auditOutcome(o: {
  report: MaxwellReport | null;
  workflows: string[];
  timedOut: boolean;
  outOfBudget: boolean;
  minutes: number;
  capUsd: number;
  spentUsd: number;
  attempt: number;
  runner: { last_subtype: string | null; exit_code: number | null; error: string | null; summary?: string | null } | null;
}): AuditProblem | null {
  const r = o.report;
  const ran = new Set((Array.isArray(r?.workflows_run) ? r!.workflows_run : []).map(asWorkflow).filter(Boolean));
  const missing = o.workflows.filter((w) => !ran.has(w));
  const counts = r?.counts && typeof r.counts === "object" && !Array.isArray(r.counts);
  if (r && r.complete === true && counts && missing.length === 0) return null;
  const entries = Array.isArray(r?.skipped) ? r!.skipped : [];
  const skipped = entries
    .map((s) => (typeof s === "string" ? s : s && typeof s === "object" ? [asWorkflow(s), (s as { reason?: unknown }).reason].filter((x) => typeof x === "string" && x).join(": ") : ""))
    .filter(Boolean)
    .map((s) => clip(redact(String(s).replace(/\s+/g, " ").trim()), 160));
  // Why each unfinished workflow didn't finish, as the audit's script recorded it.
  const kinds = new Set(entries.map((s) => (s && typeof s === "object" ? (s as { kind?: unknown }).kind : null)).filter((k): k is string => typeof k === "string"));
  // What a partial report already found is said with it: an audit that ran out of time still reports what it covered.
  const serious = (r?.counts?.critical ?? 0) + (r?.counts?.high ?? 0);
  const found = counts && serious > 0 ? `, with ${serious} critical/high finding(s) so far` : "";
  const covered = !r ? "" : ran.size ? `; its report so far covers ${[...ran].join(", ")}${found}` : `; its report so far covers no workflow${found}`;
  const tail = "; a build can't ship without a complete audit";
  const again = o.attempt > 1 ? ` (on attempt ${o.attempt} of ${AUDIT_ATTEMPTS})` : "";
  // Maxwell itself is broken or misconfigured: Mynt's to fix, and no attempt can do better until it is.
  const tool = typeof r?.tool_problem === "string" && r.tool_problem.trim() ? r.tool_problem : kinds.has("tool") ? (skipped[0] ?? "Maxwell couldn't be used") : null;
  if (tool) {
    const detail = `Maxwell couldn't be used (${clip(redact(tool.replace(/\s+/g, " ").trim()), 300)})`;
    return { kind: "tool", detail, reason: `Mynt's audit couldn't run: ${detail}${tail}`, next_step: AUDIT_NEXT.tool, retry: false };
  }
  // The model refused the security review: the auditor's own session (its last message says so), or Maxwell's runs
  // (the audit's script found it in their records). The provider's decision, so no attempt repeats it.
  const own = modelRefusal(o.runner?.summary) ?? modelRefusal(o.runner?.error);
  const theirs = r?.model_refusal && typeof r.model_refusal === "object" ? r.model_refusal : kinds.has("refused") ? {} : null;
  if (own || theirs) {
    const ids = own?.request_id ? [own.request_id] : (Array.isArray(theirs?.request_ids) ? theirs!.request_ids : []).filter((x): x is string => typeof x === "string" && /^req_[A-Za-z0-9_-]{1,80}$/.test(x)).slice(0, 3);
    const category = own?.category ?? (typeof theirs?.category === "string" && /^[a-z_ -]{1,40}$/i.test(theirs.category) ? theirs.category : null);
    const where = own ? "in the auditor's own session" : Array.isArray(theirs?.workflows) && theirs!.workflows.length ? `in ${theirs!.workflows.filter((w) => o.workflows.includes(w)).join(", ") || "Maxwell's run"}` : "in Maxwell's run";
    const detail = `the audit's model refused the security review ${where}${category ? ` [${category}]` : ""}${ids.length ? ` (request id ${ids.join(", ")})` : ""}`;
    return { kind: "refused", detail, reason: `Mynt's audit didn't finish: ${detail}${covered}${tail}`, next_step: AUDIT_NEXT.refused, retry: false };
  }
  // Out of time or budget, whether Mynt ended the auditor or its script stopped the workflows itself at the limit.
  if (o.timedOut || (!o.outOfBudget && kinds.has("time") && !kinds.has("budget"))) {
    const detail = `the auditor ran out of time (${o.minutes} min)${again}`;
    return { kind: "time", detail, reason: `Mynt's audit didn't finish: ${detail}${covered}${tail}`, next_step: AUDIT_NEXT.time, retry: false };
  }
  if (o.outOfBudget || kinds.has("budget")) {
    const detail = `the auditor used up its US$${o.capUsd} budget (Mynt's, not this build's cap)${again}`;
    return { kind: "budget", detail, reason: `Mynt's audit didn't finish: ${detail}${covered}${tail}`, next_step: AUDIT_NEXT.budget, retry: false };
  }
  // Worth another attempt only when a whole second run could do better: at least as much of the audit's budget left
  // as the first one spent without finishing.
  const retry = o.attempt < AUDIT_ATTEMPTS && o.capUsd - o.spentUsd >= Math.max(0.5, o.spentUsd);
  const twice = o.attempt > 1 ? `, on ${o.attempt === 2 ? "both" : `all ${o.attempt}`} attempts` : "";
  if (!r) {
    const s = o.runner;
    const how =
      !s || (s.last_subtype === null && s.exit_code === null)
        ? "the auditor's run broke off without a result or a report"
        : s.last_subtype === "success"
          ? "the auditor ended its turn without writing its report"
          : `the auditor stopped without writing its report (${[s.last_subtype ?? "no result", s.exit_code != null ? `exit ${s.exit_code}` : "", s.error ? clip(redact(s.error), 160) : ""].filter(Boolean).join(", ")})`;
    return { kind: "no_report", detail: how, reason: `Mynt's audit didn't finish: ${how}${twice}${tail}`, next_step: AUDIT_NEXT.no_report, retry };
  }
  const parts = [
    missing.length ? `${missing.join(", ")} not run` : "",
    skipped.length ? `skipped: ${skipped.join("; ")}` : "",
    !counts ? "no counts" : "",
    r.complete !== true && !missing.length && counts ? "not marked complete" : "",
  ].filter(Boolean);
  const detail = `its report is incomplete (${parts.join("; ")})`;
  const stalled = kinds.has("stalled");
  return { kind: stalled ? "stalled" : "incomplete", detail, reason: `Mynt's audit is incomplete: ${parts.join("; ")}${twice}${tail}`, next_step: stalled ? AUDIT_NEXT.stalled : AUDIT_NEXT.incomplete, retry };
}

// A security block names what Maxwell found (a few findings, scrubbed), so the developer knows what to fix.
export function securityGateMessage(m: MaxwellReport) {
  const counts = m.counts ?? {};
  const serious = (counts.critical ?? 0) + (counts.high ?? 0);
  const found = (Array.isArray(m.findings) ? m.findings : [])
    .filter((f): f is Record<string, unknown> => !!f && typeof f === "object" && /^(critical|high)$/i.test(String((f as { severity?: unknown }).severity ?? "")))
    .slice(0, 3)
    .map((f) => clip(redact(`${String(f.severity).toLowerCase()}: ${String(f.title ?? "untitled")}${f.file ? ` in ${String(f.file)}` : ""}`.replace(/\s+/g, " ")), 160));
  return `Security gate: ${serious} critical/high Maxwell finding(s)${found.length ? ` (${found.join("; ")}${serious > found.length ? "; …" : ""})` : ""}`;
}

export function developerBuild(b: Build) {
  return {
    id: b.id,
    app_id: b.app_id,
    goal: b.goal,
    kind: b.kind,
    repository: b.repository,
    branch: b.branch,
    status: b.status,
    phase_message: b.phase_message,
    preview_url: b.preview_url,
    // While the agent runs: its dev servers keep serving through its own review, checks and push, and Mynt stops
    // them only when the agent is done and verification starts (after shipping, preview_url).
    live_preview_url: AGENT_PHASES.includes(b.status) ? (b.live_preview_url ?? null) : null,
    pr_url: b.pr_url,
    commit_sha: b.commit_sha,
    readiness: b.readiness,
    ...(b.maxwell != null ? { maxwell: b.maxwell } : {}),
    cost_usd: b.cost_usd,
    cap_usd: b.cap_usd,
    error: b.error,
    // With an error: what to do about it (why Mynt's audit didn't count, a security finding, a failed check).
    next_step: b.next_step ?? null,
    sandbox_open_until: b.box_sandbox_id && b.box_until ? b.box_until : null,
    mode: b.mode,
    ...(b.mode === "session" ? { finish_requested_at: b.finish_requested_at } : {}),
    continued_from: b.continued_from,
    ...(b.workspace_conversation_id ? { workspace_conversation_id: b.workspace_conversation_id } : {}),
    solana: b.solana,
    ...(b.solana && b.solana_toolchain ? { solana_toolchain: b.solana_toolchain } : {}),
    created_at: b.created_at,
    updated_at: b.updated_at,
    finished_at: b.finished_at,
  };
}

// ---- what a build cost and how long it took, measured ----

export type PhaseStarts = { provisioning?: string | null; coding?: string | null; verifying?: string | null };

const cents = (usd: number) => Math.round(usd * 100);
const seconds = (from: string | null | undefined, to: number | null) => {
  const f = from ? Date.parse(from) : NaN;
  return to === null || Number.isNaN(f) || Number.isNaN(to) ? null : Math.max(0, Math.round((to - f) / 1000));
};

// A build's cost (cents, against its cap) and durations (seconds), from what Mynt recorded: cost_usd and its parts,
// the build's timestamps and its timeline's first provisioning, coding and verifying entries. A figure Mynt didn't
// measure is null, with the reason in not_measured; never 0. A running build's durations count to `now`.
export function buildMeasures(b: Build, phases: PhaseStarts, now = Date.now()) {
  const why: Record<string, string> = {};
  const ended = TERMINAL.includes(b.status);
  const nothingRan = !b.sandbox_id;
  const partsKept = b.agent_cost_usd !== null && b.sandbox_cost_usd !== null;

  // Cost against the cap: measured once Mynt has read it while the agent works; a build that never got a sandbox
  // spent nothing.
  let cost: number | null = null;
  if (partsKept || nothingRan || b.cost_usd > 0) cost = cents(b.cost_usd);
  else why.cost_cents = ended ? "Mynt didn't measure this build's cost before it ended" : "Measured once the coding agent starts";
  const part = (key: "coding_agents" | "sandboxes", usd: number | null) => {
    if (partsKept) return cents(usd!);
    if (nothingRan) return 0;
    why[`cost_parts_cents.${key}`] = cost !== null ? "Recorded before Mynt kept the parts of a build's cost" : why.cost_cents;
    return null;
  };
  let audit: number | null = null;
  if (b.audit_started_at && b.audit_cost_usd !== null) audit = cents(b.audit_cost_usd);
  else why.audit_cost_cents = b.audit_started_at ? "Not recorded for this build's audit" : ended ? "No agent audit ran for this build" : "No agent audit has started";

  // Durations: queued (until Mynt asked for the sandbox), coding (until verification started, or the build ended),
  // verifying (until it ended) and in all.
  const end = ended ? (b.finished_at ? Date.parse(b.finished_at) : null) : now;
  const started = b.sandbox_started_at ?? phases.provisioning ?? null;
  const queued = seconds(b.created_at, started ? Date.parse(started) : b.status === "queued" || (ended && nothingRan) ? end : null);
  if (queued === null) why["durations_seconds.queued"] = "Not recorded for this build";
  const verifyAt = phases.verifying ?? null;
  const coding = phases.coding ? seconds(phases.coding, verifyAt ? Date.parse(verifyAt) : end) : null;
  if (coding === null)
    why["durations_seconds.coding"] = phases.coding ? "Not recorded for this build" : ended ? "The build ended before the coding agent started" : "The coding agent hasn't started";
  const verify = verifyAt ? seconds(verifyAt, end) : null;
  if (verify === null) why["durations_seconds.verify"] = verifyAt ? "Not recorded for this build" : ended ? "The build ended before Mynt verified it" : "Verification hasn't started";
  const total = seconds(b.created_at, end);
  if (total === null) why["durations_seconds.total"] = "Not recorded for this build";

  return {
    cost_cents: cost,
    cap_cents: cents(b.cap_usd),
    cost_parts_cents: { coding_agents: part("coding_agents", b.agent_cost_usd), sandboxes: part("sandboxes", b.sandbox_cost_usd) },
    // Mynt's own audit, paid by Mynt: not part of cost_cents or the cap.
    audit_cost_cents: audit,
    timing: { queued_at: b.created_at, started_at: started, coding_started_at: phases.coding ?? null, verify_started_at: verifyAt, finished_at: ended ? b.finished_at : null },
    durations_seconds: { queued, coding, verify, total },
    measured_at: new Date(now).toISOString(),
    not_measured: why,
  };
}

export function registerCodingAgentTools(server: McpServer, store: Store, user: User, builds: BuildService, identity: LinkedAccountsService | null = null) {
  // A build of an app in one of the developer's workspaces, or their own build for no app (workspaces.ts).
  const own = async (id: string) => {
    const b = await builds.get(id);
    return b && (await canSeeBuild(store, user, b)) ? b : undefined;
  };
  // A teammate's build is read-only to them unless they may drive its sandbox (BuildService.mayDrive).
  const drive = async (b: Build) => {
    if (!(await builds.mayDrive(b, user.id)))
      throw new Error(`This build's sandbox can push to ${b.repository}: connect it yourself (connect_repository) to work in it; you can still read its files and diff`);
  };

  server.registerTool(
    "connect_repository",
    {
      title: "Connect a GitHub repository for builds",
      description:
        "Developer: let Mynt's coding agent push branches and open pull requests on one of your repositories. Install the Mynt GitHub App on it first (the result tells you where). If the GitHub account linked to your sign-in can push to it (admin, maintain or write), it's approved at once; otherwise an admin approves it, and the result says why (link your GitHub account at manage_url to skip that).",
      inputSchema: { repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/, "owner/name") },
    },
    async ({ repository }) => {
      if (!builds.repos) return fail("Pushing to repositories isn't set up on this Mynt yet; builds still run and give you a preview");
      // Mynt's managed repositories are reached through each app (start_build, get_app_repository), never by name.
      try {
        await builds.refuseManaged(repository);
      } catch (e) {
        return fail((e as Error).message);
      }
      const installation = await builds.repos.installationFor(repository);
      if (!installation) return json({ connected: false, install_url: builds.repos.installUrl(), next: `Install the app on ${repository}, then run this again` });
      const repo = repository.toLowerCase();
      const prior = (
        await store.db.query(
          `SELECT approval, repo_id, approved_via, installation_id, (checked_at > now() - make_interval(secs => $3)) AS fresh
           FROM financial_products.repo_connections WHERE developer_id = $1 AND repository = $2`,
          [user.id, repo, BuildService.OWNERSHIP_TTL_MS / 1000],
        )
      ).rows[0] as { approval: string; repo_id: string | null; approved_via: string | null; installation_id: string; fresh: boolean | null } | undefined;
      await builds.connectRepository(user.id, repository, installation);
      await store.audit(user.id, "connect_repository", repository);
      // Approved when the GitHub account linked to their sign-in can push to it (repo-ownership.ts); otherwise, until
      // an admin approves it, Mynt gives out no token for it (repo-approvals.ts). An admin's rejection stays until an
      // admin lifts it, whatever GitHub says.
      let approval = await connectionApproval(store.db, user.id, repository);
      let why: { message: string; manage_url?: string | null } | null = null;
      const unchanged = prior?.approval === APPROVED && approval === APPROVED && prior.fresh && Number(prior.installation_id) === installation;
      if (approval === REJECTED) why = { message: "An admin rejected access to it; only an admin can change that" };
      else if (!unchanged) {
        // A few GitHub calls each: at most OWNERSHIP_CHECKS_PER_MINUTE a minute per developer.
        const recent = Number(
          (
            await store.db.query(
              "SELECT count(*)::int AS n FROM financial_products.audit_log WHERE actor_id = $1 AND action = 'repository_ownership_check' AND created_at > now() - interval '1 minute'",
              [user.id],
            )
          ).rows[0]?.n ?? 0,
        );
        if (recent >= BuildService.OWNERSHIP_CHECKS_PER_MINUTE)
          return fail(`You've checked ${BuildService.OWNERSHIP_CHECKS_PER_MINUTE} repositories with GitHub in the last minute; wait a minute and run connect_repository again`);
        await store.audit(user.id, "repository_ownership_check", repository);
        const check: OwnershipCheck = await checkRepoOwnership({
          repos: builds.repos,
          identity: builds.identity ?? identity,
          userId: user.id,
          repository: repo,
          installationId: installation,
          recordedRepoId: prior?.repo_id ?? null,
        });
        if (check.approved) {
          if (approval !== APPROVED) {
            // Only from what was read: an admin's rejection landing meanwhile wins.
            const set = await store.db.query(
              `UPDATE financial_products.repo_connections SET approval = $3, repo_id = $4, approval_note = $5, approved_via = 'github', checked_at = now(),
                 decided_by = NULL, decided_at = now()
               WHERE developer_id = $1 AND repository = $2 AND approval = $6 RETURNING approval`,
              [user.id, repo, APPROVED, check.repo_id, `${check.login} can push (${check.permission}), checked with GitHub`, approval],
            );
            if (set.rows.length) {
              await store.audit(user.id, "auto_approve_repository_connection", repository, { login: check.login, permission: check.permission, repo_id: check.repo_id });
              approval = APPROVED;
            } else {
              approval = await connectionApproval(store.db, user.id, repository);
              if (approval !== APPROVED) why = { message: approval === REJECTED ? "An admin rejected access to it; only an admin can change that" : "It changed while being checked; run connect_repository again" };
            }
          } else
            await store.db.query("UPDATE financial_products.repo_connections SET repo_id = $3, checked_at = now() WHERE developer_id = $1 AND repository = $2", [user.id, repo, check.repo_id]);
        } else {
          // An approval kept from before stands only while the name is still the same repository, and one that rested on
          // their push permission only while they still have it.
          const lost = check.reason === "changed" || check.reason === "mismatch" || (prior?.approved_via === "github" && (check.reason === "no_push" || check.reason === "unlinked"));
          if (approval === APPROVED && lost) {
            await store.db.query(
              "UPDATE financial_products.repo_connections SET approval = $3, approved_via = NULL, decided_by = NULL, decided_at = NULL WHERE developer_id = $1 AND repository = $2 AND approval = $4",
              [user.id, repo, PENDING, APPROVED],
            );
            approval = PENDING;
          }
          if (approval !== APPROVED) {
            why = check;
            await store.audit(user.id, "repository_check_pending", repository, { reason: check.reason });
          }
        }
      }
      return json({
        connected: true,
        repository,
        approval,
        ...(approval !== APPROVED
          ? { why: why?.message ?? null, ...(why?.manage_url ? { manage_url: why.manage_url } : {}), next: "An admin approves access to it before builds can use it; repository_access_notices shows the decision" }
          : {}),
      });
    },
  );

  server.registerTool(
    "list_repositories",
    {
      title: "My connected repositories",
      description: "Developer: repositories builds can push to: your own connected ones, and your apps' Mynt-managed ones (managed: true).",
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => json(await builds.repositories(user.id)),
  );

  const ownApp = (appId: string) => memberApp(store, user, appId);

  server.registerTool(
    "get_app_repository",
    {
      title: "Where an app's code lives",
      description:
        "Developer: the repository an app's builds push to. By default Mynt keeps a private one for each app (managed: true), created on its first build, so you need no repository of your own; the result includes a read-only token, valid for an hour, to clone your code with. Or it's your own repository, set with set_app_repository.",
      inputSchema: { app_id: z.string() },
      annotations: { readOnlyHint: true },
    },
    async ({ app_id }) => {
      if (!(await ownApp(app_id))) return fail(`No app of yours with id '${app_id}'`);
      const set = await builds.appRepository(app_id);
      if (!set)
        return json({
          app_id,
          repository: null,
          managed: builds.managedHost ? "created on the app's first build" : false,
          next: builds.managedHost ? "start_build with this app_id" : "connect_repository, then set_app_repository",
        });
      if (!set.managed_repository) return json({ app_id, ...set });
      try {
        // The managed repository's clone credential: the app's current repository, or the one it had before it
        // moved to the developer's own (to carry its branches over).
        const read = await builds.managedReadToken(app_id);
        await store.audit(user.id, "get_app_repository", app_id, { repository: set.managed_repository, read_token: !!read });
        return json({
          app_id,
          ...set,
          ...(read
            ? {
                clone: {
                  repository: read.repository,
                  url: builds.managedHost!.cloneUrl(read.repository),
                  username: read.username,
                  password: read.password,
                  expires_in_minutes: read.expires_in_minutes,
                  note: "Read-only. Use it as git's password (a credential helper), not in the URL. To move to your own repository: clone, push to yours, connect_repository, then set_app_repository.",
                },
              }
            : {}),
        });
      } catch (e) {
        return fail((e as Error).message);
      }
    },
  );

  server.registerTool(
    "set_app_repository",
    {
      title: "Use your own repository for an app",
      description:
        "Developer: from now on, the app's builds push to one of your own connected repositories instead of the one Mynt manages for it; or, given the app's own managed repository (get_app_repository names it), back to that. Builds already made stay where they are (continue_from works within one repository: push the managed repository's branch to yours first if you want to carry on from it).",
      inputSchema: { app_id: z.string(), repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/, "owner/name") },
    },
    async ({ app_id, repository }) => {
      if (!(await ownApp(app_id))) return fail(`No app of yours with id '${app_id}'`);
      try {
        const r = await builds.setAppRepository(user, app_id, repository);
        await store.audit(user.id, "set_app_repository", app_id, { repository: r.repository, previous: r.previous });
        return json(r);
      } catch (e) {
        return fail((e as Error).message);
      }
    },
  );

  server.registerTool(
    "start_build",
    {
      title: "Start a coding-agent build",
      description:
        "Developer: have Mynt's coding agent build or ship one of your experiences in a sandbox: it writes the code, passes a Maxwell security audit (critical/high findings block it) and a production-readiness checklist, deploys a preview and, with a connected repository, opens a pull request. Spend is capped per build and per month. Track it with get_build.",
      inputSchema: {
        goal: z.string().min(10).describe("What to build or change, in plain words"),
        app_id: z.string().optional().describe("The experience to build (its products, terms and screens are given to the agent)"),
        repository: z
          .string()
          .optional()
          .describe("A connected repository (owner/name) to push to. Default: the app's own repository, which Mynt creates and manages for it unless you chose yours with set_app_repository"),
        cap_usd: z.number().positive().optional().describe("Spend cap for this build, up to the platform maximum"),
        solana: z
          .boolean()
          .optional()
          .describe("Give the agents the Solana toolchain (Agave, Anchor, Rust) to build an Anchor program beside the app; on by default when the app has programs reserved"),
        mode: z
          .enum(["once", "session"])
          .default("once")
          .describe(
            "once (default): the agent builds and ships in one go. session: it does your first request, then stays open for your next ones (steer_build), keeping its context, until you call finish_build or it has been idle 15 minutes; then it ships and Mynt verifies it as usual. Idle time counts against the cap",
          ),
        continue_from: z
          .string()
          .optional()
          .describe("An earlier build of yours to start from: the branch it pushed (same app and repository), or, for a build that verification blocked or failed, the source Mynt kept of it"),
        kind: z.string().optional().describe("An app kind to start from (list_app_kinds): the agent scaffolds the starter app with that kind's screens"),
      },
    },
    async ({ goal, app_id, repository, cap_usd, solana, mode, continue_from, kind }) => {
      if (!builds.enabled) return fail("Coding-agent builds aren't enabled on this Mynt yet");
      if (app_id) {
        if (!(await ownApp(app_id))) return fail(`No app of yours with id '${app_id}'`);
      }
      try {
        const b = await builds.start(user, { goal, app_id, repository, cap_usd, solana, mode, continue_from, kind });
        // Removed from the app's workspace while this was starting: the build is stopped at once (offboarding
        // removes the membership before it stops builds, so one of the two always sees the other).
        if (b.app_id && !(await memberApp(store, user, b.app_id))) {
          await builds.stop(b, "Its developer left the app's workspace").catch(() => undefined);
          return fail(`No app of yours with id '${b.app_id}'`);
        }
        await store.audit(user.id, "start_build", b.id, { app_id: b.app_id, repository: b.repository, cap_usd: b.cap_usd, mode, continue_from: continue_from ?? null, kind: b.kind });
        return json({ ...developerBuild(b), track_with: "get_build", ...(mode === "session" ? { next: "steer_build with each request; finish_build to ship" } : {}) });
      } catch (e) {
        return fail((e as Error).message);
      }
    },
  );

  server.registerTool(
    "list_builds",
    {
      title: "My builds",
      description:
        "Developer: the coding-agent builds of your workspaces' apps (whoever started them) and your own builds for no app, newest first, with status, cost and links; plus this month's spend against your budget, and what a new build's cap may be (`budget`: the default cap, what's left of your month and, with app_id, of the app's workspace, the smallest budget a build starts with, and the cap a session build must be above).",
      inputSchema: { status: z.enum(BUILD_STATUSES).optional(), app_id: z.string().optional().describe("Only this app's builds") },
      annotations: { readOnlyHint: true },
    },
    async ({ status, app_id }) =>
      json({
        month_spend_usd: await builds.monthSpend(user.id),
        monthly_cap_usd: builds.config.monthlyCapUsd,
        // The workspace's budget only for an app the developer works on.
        budget: await builds.budget(user.id, app_id && (await memberApp(store, user, app_id)) ? app_id : null),
        builds: await (async () => {
          const list = await builds.listVisible(user.id, status, app_id);
          const phases = await builds.phaseStarts(list.map((b) => b.id));
          return list.map((b) => ({ ...developerBuild(b), goal: b.goal.slice(0, 140), ...buildMeasures(b, phases.get(b.id) ?? {}) }));
        })(),
      }),
  );

  server.registerTool(
    "get_build",
    {
      title: "Track a build",
      description:
        "Developer: one build in full: its phase, timeline, cost against the cap, the Maxwell security summary, readiness checks, preview URL and pull request.",
      inputSchema: { build_id: z.string() },
      annotations: { readOnlyHint: true },
    },
    async ({ build_id }) => {
      const b = await own(build_id);
      if (!b) return fail(`No build of yours with id '${build_id}'`);
      const phases = (await builds.phaseStarts([b.id])).get(b.id) ?? {};
      const release = await builds.releaseOf(b.id);
      return json({ ...developerBuild(b), ...buildMeasures(b, phases), ...(release ? { release } : {}), timeline: await builds.events(b.id) });
    },
  );

  server.registerTool(
    "get_build_release",
    {
      title: "A build's signed release",
      description:
        "Developer: what Mynt built once while verifying a build and what it signed about it. Each container image with its digest, the sha256 and size of its stored archive, whether Mynt's signature on it verifies, its scan and its SBOM; and, with documents: true, the release's own files, so it can be checked without Mynt: the manifest (sha256sum format) and its signature, the SLSA provenance statement and the verification summary (in-toto, DSSE envelopes), Mynt's public release key, the cosign commands that check them, and a link to each image's SBOM that works for ten minutes. A build made before Mynt kept images, or on a Mynt with no image store, has no release: it says so.",
      inputSchema: { build_id: z.string(), documents: z.boolean().default(false).describe("Also return the signed files themselves") },
      annotations: { readOnlyHint: true },
    },
    async ({ build_id, documents }) => {
      const b = await own(build_id);
      if (!b) return fail(`No build of yours with id '${build_id}'`);
      const release = await builds.releaseOf(b.id);
      if (!release) return json({ build_id: b.id, release: null, reason: builds.releasing ? "Mynt kept no images for this build: it was verified before Mynt built images once, or it never reached the image stage" : "This Mynt has no image store, so it keeps no images: hosting builds each app on its own machine from the verified commit" });
      return json({ ...release, ...(documents ? { documents: await builds.releaseDocuments(b.id) } : {}) });
    },
  );

  server.registerTool(
    "get_build_activity",
    {
      title: "What the coding agent is doing",
      description:
        "Developer: what the coding agent did (its messages, commands and edits), kept after its sandbox stops. Without `after`, the latest entries, newest first. To follow a build, pass the `cursor` you got back as `after`: you get only what's new, oldest first, and a new cursor.",
      inputSchema: {
        build_id: z.string(),
        limit: z.number().int().min(1).max(200).default(30),
        after: z.number().int().min(0).optional().describe("A cursor from an earlier call: only entries after it"),
        text_deltas: z
          .boolean()
          .default(false)
          .describe("Also return the words of a message as the agent writes it (text_delta entries, tied to the message by `stream`)"),
        reasoning: z
          .boolean()
          .default(false)
          .describe("Also return the agent's reasoning, scrubbed of secrets as its messages are: `thinking` entries, and with text_deltas its words as it thinks (thinking_delta entries, tied to their `thinking` entry by `stream`)"),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ build_id, limit, after, text_deltas, reasoning }) => {
      // A follower (a cursor, or the words as they're written) gets the agent's log read now if it's over a second old.
      const follow = after !== undefined || text_deltas;
      const b = await own(build_id);
      if (!b) return fail(`No build of yours with id '${build_id}'`);
      if (follow) await builds.freshenActivity(b);
      return json({ status: b.status, phase_message: b.phase_message, ...(await builds.activity(b, { limit, after, textDeltas: text_deltas, reasoning })) });
    },
  );

  server.registerTool(
    "steer_build",
    {
      title: "Steer a running build",
      description:
        "Developer: send the coding agent an instruction mid-build (e.g. 'use the existing design system'). It interrupts the agent's current turn and becomes the next one. In a session it's your next request; once the session is finishing it's refused, and one sent at the very moment it starts finishing is held back: the build's timeline then says it wasn't delivered (steered: true means Mynt queued it, not that the agent read it).",
      inputSchema: { build_id: z.string(), message: z.string().min(3) },
    },
    async ({ build_id, message }) => {
      const b = await own(build_id);
      if (!b) return fail(`No build of yours with id '${build_id}'`);
      // A build runs on its starter's budget: a teammate starts their own, carrying on from it (continue_from).
      if (b.developer_id !== user.id) return fail("Only the developer who started this build can steer it (it spends their budget); start your own with continue_from");
      try {
        await builds.steer(b, message);
        return json({ build_id, steered: true });
      } catch (e) {
        return fail((e as Error).message);
      }
    },
  );

  server.registerTool(
    "finish_build",
    {
      title: "Finish a session build and ship it",
      description:
        "Developer: end a session build (start_build with mode 'session'). Once its current request is done, the agent reviews, checks, previews and pushes the work, then Mynt verifies it in a clean sandbox exactly as any build: only that verification decides whether it ships. Follow it with get_build.",
      inputSchema: { build_id: z.string() },
    },
    async ({ build_id }) => {
      const b = await own(build_id);
      if (!b) return fail(`No build of yours with id '${build_id}'`);
      try {
        const r = await builds.finish(b);
        await store.audit(user.id, "finish_build", b.id);
        return json({ build_id, ...r, track_with: "get_build" });
      } catch (e) {
        return fail((e as Error).message);
      }
    },
  );

  server.registerTool(
    "stop_build",
    {
      title: "Stop a build",
      description: "Developer: stop a build now; its sandbox is stopped and billing ends.",
      inputSchema: { build_id: z.string(), reason: z.string().default("Stopped by the developer") },
      annotations: { destructiveHint: true },
    },
    async ({ build_id, reason }) => {
      const b = await own(build_id);
      return b ? json(developerBuild(await builds.stop(b, reason))) : fail(`No build of yours with id '${build_id}'`);
    },
  );

  // The sandbox where the coding agents work: the developer can look around, run things and edit alongside them.
  const onBox = async <T>(build_id: string, f: (b: Build) => Promise<T>) => {
    const b = await own(build_id);
    if (!b) return fail(`No build of yours with id '${build_id}'`);
    try {
      return json(await f(b));
    } catch (e) {
      return fail((e as Error).message);
    }
  };

  server.registerTool(
    "reopen_sandbox",
    {
      title: "Reopen a finished build's sandbox",
      description:
        "Developer: a fresh sandbox on a finished build's pushed branch, with the coding team's workspace, for a few hours: then open_sandbox_editor, sandbox_run, sandbox_files and sandbox_diff work on it, and you can commit and push to the branch. Call again to see when it's ready.",
      inputSchema: { build_id: z.string(), hours: z.number().min(1).max(8).default(4) },
    },
    async ({ build_id, hours }) =>
      onBox(build_id, async (b) => {
        if (b.developer_id !== user.id) throw new Error("Only the developer who started this build can reopen its sandbox (it spends their budget); start your own with continue_from");
        if (b.box_sandbox_id && b.box_until && Date.parse(b.box_until) > Date.now()) {
          const ready = await builds.boxReady(b);
          return { build_id, ready, until: b.box_until, ...(ready ? { next: "open_sandbox_editor or sandbox_run" } : { next: "call reopen_sandbox again in a few seconds" }) };
        }
        return { build_id, ...(await builds.reopen(b, hours)), ready: false, next: "call reopen_sandbox again in a few seconds" };
      }),
  );

  server.registerTool(
    "close_sandbox",
    {
      title: "Close a reopened sandbox",
      description: "Developer: end the sandbox you reopened on a build's branch (anything not pushed is lost).",
      inputSchema: { build_id: z.string() },
      annotations: { destructiveHint: true },
    },
    async ({ build_id }) => onBox(build_id, (b) => builds.closeBox(b)),
  );

  server.registerTool(
    "open_sandbox_editor",
    {
      title: "Open the build's sandbox in VS Code",
      description:
        "Developer: VS Code in your browser on the sandbox where the coding agents are building your app, with a terminal. Returns a private link and a password. Works while the build runs and, after it ships, while its preview is up.",
      inputSchema: { build_id: z.string() },
    },
    async ({ build_id }) => onBox(build_id, async (b) => (await drive(b), builds.openEditor(b))),
  );

  server.registerTool(
    "sandbox_run",
    {
      title: "Run a command in the build's sandbox",
      description:
        "Developer: run a shell command in your build's sandbox, in the app's directory (e.g. 'npm test', 'docker compose ps', 'git log --oneline -5'). Output is capped and secrets are scrubbed; every command is on the build's timeline.",
      inputSchema: { build_id: z.string(), command: z.string().min(1).max(4000), timeout_seconds: z.number().int().min(1).max(300).default(60) },
    },
    async ({ build_id, command, timeout_seconds }) => onBox(build_id, async (b) => (await drive(b), builds.boxExec(b, command, timeout_seconds))),
  );

  server.registerTool(
    "sandbox_files",
    {
      title: "Browse the build's files",
      description: "Developer: list a directory or read a file in your build's sandbox (paths relative to the app, e.g. 'api/src/server.ts').",
      inputSchema: { build_id: z.string(), path: z.string().max(1000).default(".") },
      annotations: { readOnlyHint: true },
    },
    async ({ build_id, path }) => {
      // Inside the app's directory only: no absolute path, no way up out of it.
      if (path.startsWith("/") || path.startsWith("~") || path.split(/[\\/]+/).includes("..")) return fail("Give a path inside the app's directory (no leading / and no ..)");
      return onBox(build_id, (b) => builds.boxFiles(b, path));
    },
  );

  server.registerTool(
    "sandbox_diff",
    {
      title: "What the agents changed",
      description: "Developer: git status and the full diff of your app in the build's sandbox, so far.",
      inputSchema: { build_id: z.string() },
      annotations: { readOnlyHint: true },
    },
    async ({ build_id }) => onBox(build_id, (b) => builds.boxDiff(b)),
  );
}

export function registerCodingAgentAdminTools(server: McpServer, builds: BuildService) {
  server.registerTool(
    "list_all_builds",
    {
      title: "All builds and spend",
      description: "Admin: every developer's coding-agent builds, newest first, and total spend this month.",
      inputSchema: { status: z.enum(BUILD_STATUSES).optional() },
      annotations: { readOnlyHint: true },
    },
    async ({ status }) => {
      const all = await builds.listFor(null, status);
      // Preview links are credentials for the build's developer only.
      return json({ builds: all.map(({ source_url, agent_report, live_preview_url, ...b }) => b), total_cost_usd: all.reduce((s, b) => s + b.cost_usd, 0) });
    },
  );

  server.registerTool(
    "solana_build_environment",
    {
      title: "Pre-built Solana build environment",
      description:
        "Admin: the snapshot Solana build and verify sandboxes boot from (the pinned toolchain installed and checked, Anchor's image pulled by digest), keyed by the toolchain pins. 'status' shows it; 'prepare' builds it now instead of on the first Solana build; 'rebuild' replaces it. Each sandbox booted from it re-hashes it against Mynt's record before use, and installs from the pinned, checksum-verified downloads on any mismatch.",
      inputSchema: { action: z.enum(["status", "prepare", "rebuild"]).default("status") },
    },
    async ({ action }) => {
      try {
        const env = builds.solanaEnv;
        if (action !== "status") await env.prepare(action === "rebuild");
        const all = await env.list();
        const current = all.find((r) => r.key === env.key) ?? null;
        return json({
          supported: env.supported,
          key: env.key,
          toolchain: toolchainRecord(),
          current,
          // What a sandbox booted from it skips: the builder's own measured install and image pull.
          saves_seconds_per_sandbox: current?.status === "ready" ? current.install_seconds : null,
          earlier: all.filter((r) => r.key !== env.key).map(({ key, status, snapshot_id, uses, error, ready_at }) => ({ key, status, snapshot_id, uses, error, ready_at })),
        });
      } catch (e) {
        return { content: [{ type: "text" as const, text: (e as Error).message }], isError: true };
      }
    },
  );
}

export { activitySummary } from "./activity.js";
