// What admins check first: is anything failing, stuck or costing more than it should, across the agents (builds,
// the product desk and its algorithm explorers, governance review, the connector), developers' hosting and the
// server's backups. Read-only.
import { confidentialHostStatus } from "./confidential/host.js";
import { storedTotals } from "./build-releases.js";
import { IMAGE_STORE_KEYS, IMAGE_STORE_SETTINGS, imageStoreMissing } from "./image-store.js";
import { COVENANT_HOOK_ELIGIBLE } from "./covenant-schema.js";
import { readFile } from "node:fs/promises";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { Db } from "./db.js";
import { namesMoneyMovement } from "./money-rails.js";
import { overdueAgreementAudits } from "./agreement-audits.js";
import { openSlaBreaches } from "./agreement-slas.js";
import { QUOTA_PATTERN } from "./transient.js";
import { overdueRiskReviews } from "./risk-register.js";
import { documentStoreMissing, scannerFromEnv } from "./document-store.js";
import { overdueSecretarial } from "./secretarial.js";
import { notBenchmark } from "./benchmark-marker.js";
import { roleBackendMissing } from "./model-backends/index.js";
import { overdueRiskModelValidations, unhealthyRiskModels } from "./risk-models.js";

const json = (value: unknown) => ({ content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }] });

// Each agent's runs: its table, the statuses that mean it's finished, and the ones that mean it went wrong.
const RUNS = [
  { name: "builds", table: "build_runs", done: ["succeeded", "blocked", "failed", "stopped", "over_budget"], bad: ["failed", "blocked", "over_budget"] },
  { name: "desk", table: "desk_jobs", done: ["succeeded", "failed", "stopped", "over_budget", "done"], bad: ["failed", "over_budget"] },
  { name: "reviews", table: "review_cases", done: ["ready", "decided", "failed", "stopped", "over_budget"], bad: ["failed", "over_budget"] },
  { name: "explorers", table: "explore_jobs", done: ["finished", "failed", "stopped", "over_budget"], bad: ["failed", "over_budget"] },
  { name: "connector", table: "bd_runs", done: ["succeeded", "failed", "stopped", "over_budget", "done"], bad: ["failed", "over_budget"] },
] as const;

// Backups of Supabase are made on the host by deploy/host/backup.sh, which writes a small status file for this.
export const DEFAULT_BACKUP_STATUS_FILE = "/var/lib/mynt/backup-status.json";
const BACKUP_STALE_HOURS = 26;

type BackupFile = {
  at?: string;
  ok?: boolean;
  local?: string | null;
  offsite?: "uploaded" | "local_only" | "failed" | null;
  bytes?: number | null;
  error?: string | null;
  last_success_at?: string;
  verify?: { at?: string; ok?: boolean; backup?: string | null; tables?: Record<string, number>; storage_files?: number | null; error?: string | null };
};

export async function backupStatus(file = process.env.MYNT_BACKUP_STATUS_FILE || DEFAULT_BACKUP_STATUS_FILE, now = Date.now()) {
  let s: BackupFile;
  try {
    s = JSON.parse(await readFile(file, "utf8")) as BackupFile;
  } catch (e) {
    const missing = (e as NodeJS.ErrnoException).code === "ENOENT";
    return {
      section: { status: missing ? "no status file" : "status file unreadable" },
      attention: [missing ? "backups: no backup has run on this server (no status file); see Backups in docs/reference/operations.md" : "backups: the status file can't be read"],
    };
  }
  const age = s.last_success_at ? (now - Date.parse(s.last_success_at)) / 3_600_000 : null;
  const attention = [
    ...(age === null || Number.isNaN(age)
      ? ["backups: no backup has succeeded yet"]
      : age > BACKUP_STALE_HOURS
        ? [`backups: the last successful backup was ${Math.floor(age)}h ago`]
        : []),
    ...(s.ok === false ? [`backups: the last run failed${s.error ? `: ${s.error}` : ""}`] : []),
    ...(s.offsite === "local_only" ? ["backups are on this server only; add an off-site bucket"] : []),
    ...(s.verify?.ok === false ? [`backups: the last restore test failed${s.verify.error ? `: ${s.verify.error}` : ""}`] : []),
  ];
  return {
    section: {
      last_run_at: s.at ?? null,
      ok: s.ok ?? null,
      last_success_at: s.last_success_at ?? null,
      offsite: s.offsite ?? null,
      bytes: s.bytes ?? null,
      local: s.local ?? null,
      error: s.error ?? null,
      last_verify: s.verify ? { at: s.verify.at ?? null, ok: s.verify.ok ?? null, tables: s.verify.tables ?? {}, error: s.verify.error ?? null } : null,
    },
    attention,
  };
}

export async function opsStatus(db: Db, opts: { hours?: number; stuckMinutes?: number; backupStatusFile?: string } = {}) {
  const hours = opts.hours ?? 24;
  const stuck = opts.stuckMinutes ?? 120;
  const exists = async (table: string) => !!(await db.query(`SELECT to_regclass('financial_products.${table}') AS t`)).rows[0]?.t;
  const agents: Record<string, unknown> = {};
  for (const r of RUNS) {
    if (!(await exists(r.table))) continue;
    const t = `financial_products.${r.table}`;
    const byStatus = Object.fromEntries(
      (await db.query(`SELECT status, count(*)::int AS n FROM ${t} WHERE created_at > now() - make_interval(hours => $1) GROUP BY status ORDER BY status`, [hours])).rows.map(
        (x) => [x.status as string, x.n as number],
      ),
    );
    const failures = (
      await db.query(
        `SELECT id, status, left(coalesce(error, ''), 300) AS error, created_at FROM ${t} WHERE status = ANY($1) AND created_at > now() - make_interval(hours => $2) ORDER BY created_at DESC LIMIT 10`,
        [r.bad, hours],
      )
    ).rows;
    const stuckRuns = (
      await db.query(`SELECT id, status, created_at FROM ${t} WHERE NOT (status = ANY($1)) AND created_at < now() - make_interval(mins => $2) ORDER BY created_at LIMIT 10`, [r.done, stuck])
    ).rows;
    const spend = Number((await db.query(`SELECT coalesce(sum(cost_usd), 0) AS s FROM ${t} WHERE created_at >= date_trunc('month', now())`)).rows[0]?.s ?? 0);
    agents[r.name] = { last_hours: byStatus, failures, stuck: stuckRuns, spend_this_month_usd: Math.round(spend * 100) / 100 };
  }
  // The image store (image-store.ts): whether Mynt builds once and deploys by digest, and what it holds. A store that
  // is half set up keeps nothing, which is worth saying: builds go on being rebuilt on each app's machine.
  const missing = imageStoreMissing();
  const all = IMAGE_STORE_SETTINGS.length + IMAGE_STORE_KEYS.length;
  const totals = await storedTotals(db);
  const imageStore = {
    status: missing.length === 0 ? "Image store: set up. Mynt builds each image once, signs it, and hosting runs it by digest" : "Image store: not set up. Mynt keeps no images, and hosting builds each app on its own machine from the verified commit",
    missing,
    builds_with_stored_images: totals.releases,
    // Not measured when nothing is stored: never 0.
    stored_bytes: totals.bytes,
    attention: missing.length > 0 && missing.length < all ? `image store: half set up (${missing.join(", ")} missing), so no images are kept` : null,
  };
  // Legal entities' drives and secretarial calendars (entity-drive.ts, secretarial.ts): whether documents can be stored
  // and are scanned, uploads Mynt's checks refused lately, and secretarial obligations overdue (they never block a
  // product's or an app's promotion).
  const docsMissing = documentStoreMissing();
  const entityDocs = (await exists("entity_files"))
    ? {
        status: docsMissing.length ? `Entity documents: not set up (${docsMissing.join(", ")} missing): nothing can be uploaded` : "Entity documents: set up",
        missing: docsMissing,
        malware_scan: scannerFromEnv() ? "clamav" : "not_scanned",
        linked_entities: Number((await db.query(`SELECT count(DISTINCT we.entity_id)::int AS n FROM financial_products.workspace_entities we JOIN financial_products.entities e ON e.id = we.entity_id WHERE ${notBenchmark("e")}`)).rows[0]?.n ?? 0),
        documents: Number((await db.query(`SELECT count(*)::int AS n FROM financial_products.entity_files f JOIN financial_products.entities e ON e.id = f.entity_id WHERE f.deleted_at IS NULL AND ${notBenchmark("e")}`)).rows[0]?.n ?? 0),
        refused_uploads: Number((await db.query(`SELECT count(*)::int AS n FROM financial_products.audit_log WHERE action = 'entity_document_rejected' AND created_at > now() - make_interval(hours => $1)`, [hours])).rows[0]?.n ?? 0),
        infected_uploads: Number((await db.query(`SELECT count(*)::int AS n FROM financial_products.audit_log WHERE action = 'entity_document_rejected' AND details->>'outcome' = 'infected' AND created_at > now() - make_interval(hours => $1)`, [hours])).rows[0]?.n ?? 0),
      }
    : null;
  const secretarial = (await exists("secretarial_obligations")) ? await overdueSecretarial(db) : { count: 0, entities: [] };
  const hosting: Record<string, unknown> = {};
  if (await exists("hosting_tenants")) {
    hosting.tenants = Object.fromEntries(
      (await db.query("SELECT status, count(*)::int AS n FROM financial_products.hosting_tenants GROUP BY status ORDER BY status")).rows.map((x) => [x.status as string, x.n as number]),
    );
    hosting.failed_tenants = (await db.query("SELECT id, left(coalesce(error, ''), 300) AS error, updated_at FROM financial_products.hosting_tenants WHERE status = 'failed' ORDER BY updated_at DESC LIMIT 10")).rows;
  }
  if (await exists("hosted_apps")) {
    const hasError = !!(await db.query("SELECT 1 FROM information_schema.columns WHERE table_schema = 'financial_products' AND table_name = 'hosted_apps' AND column_name = 'error'")).rows.length;
    hosting.apps = Object.fromEntries(
      (await db.query("SELECT status, count(*)::int AS n FROM financial_products.hosted_apps GROUP BY status ORDER BY status")).rows.map((x) => [x.status as string, x.n as number]),
    );
    hosting.stopped_apps = (
      await db.query(
        `SELECT app_id, ${hasError ? "left(coalesce(error, ''), 300)" : "''"} AS error, updated_at FROM financial_products.hosted_apps WHERE status = 'stopped' ORDER BY updated_at DESC LIMIT 10`,
      )
    ).rows;
    hosting.stuck_deploys = (
      await db.query("SELECT app_id, updated_at FROM financial_products.hosted_apps WHERE status = 'deploying' AND updated_at < now() - make_interval(mins => $1) LIMIT 10", [45])
    ).rows;
  }
  // Vendors' standard services: Mynt's conformance runs that failed, and subscriptions whose calls mostly err.
  const vendors: { failed_conformance: unknown[]; erroring_subscriptions: { subscription_id: string; calls: number; errors: number }[] } = {
    failed_conformance: [],
    erroring_subscriptions: [],
  };
  if (await exists("vendor_conformance_runs")) {
    vendors.failed_conformance = (
      await db.query(
        `SELECT r.offering_id, o.name AS offering, r.created_at FROM financial_products.vendor_conformance_runs r JOIN financial_products.vendor_offerings o ON o.id = r.offering_id
         WHERE NOT r.passed AND r.created_at > now() - make_interval(hours => $1) ORDER BY r.created_at DESC LIMIT 10`,
        [hours],
      )
    ).rows;
    vendors.erroring_subscriptions = (
      await db.query(
        `SELECT subscription_id, sum(ok + errors)::int AS calls, sum(errors)::int AS errors FROM financial_products.vendor_usage
         WHERE day > current_date - $1::int GROUP BY subscription_id HAVING sum(ok + errors) >= 10 AND sum(errors) * 5 > sum(ok + errors) ORDER BY sum(errors) DESC LIMIT 10`,
        [Math.max(1, Math.ceil(hours / 24))],
      )
    ).rows as typeof vendors.erroring_subscriptions;
  }
  // The mainnet program gate: programs a newer vulnerability database flagged, and reviews waiting for an admin.
  // And a red team set to a second model backend whose key, model or token prices aren't set: no review can start.
  const solana: { flagged_programs: unknown[]; reviews_awaiting_approval: number; red_team_backend_missing: string | null } = { flagged_programs: [], reviews_awaiting_approval: 0, red_team_backend_missing: roleBackendMissing("program-red-team") };
  if (await exists("solana_program_flags"))
    solana.flagged_programs = (await db.query("SELECT id, program_id, db_version, created_at FROM financial_products.solana_program_flags WHERE status = 'open' ORDER BY created_at LIMIT 20")).rows;
  if (await exists("solana_mainnet_reviews"))
    solana.reviews_awaiting_approval = Number((await db.query("SELECT count(*)::int AS n FROM financial_products.solana_mainnet_reviews WHERE status = 'awaiting_approval'")).rows[0]?.n ?? 0);
  // Product health: records that can't move on, snapshots overdue for the chain, and a worker that isn't running.
  const productHealth: { stalled: unknown[]; overdue: number; sponsored_products: number; worker_last_ran: string | null } = { stalled: [], overdue: 0, sponsored_products: 0, worker_last_ran: null };
  if (await exists("product_health_snapshots")) {
    const s = "financial_products.product_health_snapshots";
    productHealth.stalled = (await db.query(`SELECT product_id, pool_id, sequence, stalled_reason FROM ${s} WHERE stalled_reason IS NOT NULL ORDER BY created_at LIMIT 20`)).rows;
    productHealth.overdue = Number(
      (
        await db.query(
          `SELECT count(*)::int AS n FROM ${s} r WHERE NOT r.on_chain AND r.publish_deadline < now() AND (r.status = 'ready' OR r.status = 'missed')
             AND r.epoch = (SELECT COALESCE(MAX(a.epoch), 0) FROM financial_products.product_health_anchors a WHERE a.subject = r.subject)`,
        )
      ).rows[0]?.n ?? 0,
    );
    if (await exists("sponsorships")) productHealth.sponsored_products = Number((await db.query("SELECT count(DISTINCT product_id)::int AS n FROM financial_products.sponsorships WHERE status = 'approved'")).rows[0]?.n ?? 0);
    const tick = (await db.query("SELECT last_tick_at FROM financial_products.product_health_worker WHERE id = 'worker'")).rows[0]?.last_tick_at as string | Date | undefined;
    productHealth.worker_last_ran = tick ? new Date(tick).toISOString() : null;
  }
  // Licence providers' covenants: products paused, breaches open (sandbox ones are counted apart), and the timer.
  const covenants: { paused_products: number; open_breaches: number; open_sandbox_breaches: number; unknown_too_long: number; active_rules: number; blocked_webhooks: number; open_breaches_alert_undelivered: number; timer_last_ran: string | null } = { paused_products: 0, open_breaches: 0, open_sandbox_breaches: 0, unknown_too_long: 0, active_rules: 0, blocked_webhooks: 0, open_breaches_alert_undelivered: 0, timer_last_ran: null };
  if (await exists("covenants")) {
    const f = "financial_products";
    const c = (await db.query(
      `SELECT (SELECT count(DISTINCT h.product_id)::int FROM ${f}.covenant_holds h JOIN ${f}.sponsorships s ON s.id = h.sponsorship_id WHERE h.released_at IS NULL AND s.status = 'approved') AS paused,
              (SELECT count(*)::int FROM ${f}.covenants WHERE deleted_at IS NULL) AS active,
              (SELECT count(*)::int FROM ${f}.covenants c JOIN ${f}.covenant_breaches b ON b.id = c.open_breach_id WHERE NOT b.sandbox) AS open_live,
              (SELECT count(*)::int FROM ${f}.covenants c JOIN ${f}.covenant_breaches b ON b.id = c.open_breach_id WHERE b.sandbox) AS open_sandbox,
              (SELECT count(*)::int FROM ${f}.covenants c JOIN ${f}.covenant_breaches b ON b.id = c.open_unknown_breach_id WHERE NOT b.sandbox) AS unknown,
              (SELECT count(*)::int FROM ${f}.webhooks w WHERE w.entity_id IS NOT NULL AND EXISTS (SELECT 1 FROM unnest(w.events) e WHERE e LIKE 'covenant.%') AND NOT ${COVENANT_HOOK_ELIGIBLE}) AS blocked,
              (SELECT count(DISTINCT c.id)::int FROM ${f}.covenants c JOIN ${f}.covenant_breach_events e ON e.breach_id = c.open_breach_id WHERE e.event = 'alert_undelivered') AS undelivered`,
    )).rows[0] as { paused: number; active: number; open_live: number; open_sandbox: number; unknown: number; blocked: number; undelivered: number };
    covenants.paused_products = Number(c.paused ?? 0);
    covenants.active_rules = Number(c.active ?? 0);
    covenants.open_breaches = Number(c.open_live ?? 0);
    covenants.open_sandbox_breaches = Number(c.open_sandbox ?? 0);
    covenants.unknown_too_long = Number(c.unknown ?? 0);
    covenants.blocked_webhooks = Number(c.blocked ?? 0);
    covenants.open_breaches_alert_undelivered = Number(c.undelivered ?? 0);
    if (await exists("product_health_worker")) {
      const tick = (await db.query("SELECT last_tick_at FROM financial_products.product_health_worker WHERE id = 'covenants'")).rows[0]?.last_tick_at as string | Date | undefined;
      covenants.timer_last_ran = tick ? new Date(tick).toISOString() : null;
    }
  }
  const covenantTimerIdle = covenants.active_rules > 0 && (!covenants.timer_last_ran || Date.now() - new Date(covenants.timer_last_ran).getTime() > 15 * 60 * 1000);
  const workerIdle = productHealth.sponsored_products > 0 && (!productHealth.worker_last_ran || Date.now() - new Date(productHealth.worker_last_ran).getTime() > 60 * 60 * 1000);
  // A provider out of allowance stops everything that needs a machine: say so first, with what to do.
  const hit = (rows: unknown) => ((rows as { error?: string }[] | undefined) ?? []).some((f) => QUOTA_PATTERN.test(f.error ?? ""));
  const backups = await backupStatus(opts.backupStatusFile);
  const quota = Object.values(agents).some((a) => hit((a as { failures: unknown }).failures)) || hit(hosting.failed_tenants) || hit(hosting.stopped_apps);
  // A stored service type named as if it moves money, declared as not: it runs outside the money rails.
  const { rows: undeclared } = await db.query<{ region: string; key: string; name: string }>("SELECT region, key, name FROM financial_products.service_types WHERE moves_money = false AND NOT quote");
  const moneyNameMismatches = undeclared.filter((t) => namesMoneyMovement(t.key) || namesMoneyMovement(t.name)).map((t) => `${t.region}/${t.key}`);
  // A sponsor reported more than was asked. Open pool flags below are the ones that stay until someone deals with them.
  const poolFlags = (await exists("audit_log"))
    ? Number((await db.query(`SELECT count(*)::int AS n FROM financial_products.audit_log WHERE action = 'pool_movement_over_settlement' AND COALESCE(details->>'sandbox', 'false') <> 'true' AND created_at > now() - make_interval(hours => $1)`, [hours])).rows[0]?.n ?? 0)
    : 0;
  const openPoolFlags = (await exists("pool_flags"))
    ? ((await db.query(`SELECT kind, count(*)::int AS n FROM financial_products.pool_flags WHERE status = 'open' AND NOT sandbox GROUP BY kind ORDER BY kind`)).rows as unknown as { kind: string; n: number }[])
    : [];
  // Devnet treasuries whose attesters changed on chain: Mynt stopped approving deposits to them (treasury.ts).
  const flaggedTreasuries = (await exists("treasury_pools"))
    ? Number((await db.query(`SELECT count(*)::int AS n FROM financial_products.treasury_pools WHERE attesters_flag IS NOT NULL`)).rows[0]?.n ?? 0)
    : 0;
  // Treasuries whose program, upgrade authority or multisig changed since registration (the watch, treasury.ts).
  const changedTreasuries = (await exists("treasury_pools"))
    ? Number((await db.query(`SELECT count(*)::int AS n FROM financial_products.treasury_pools WHERE program_flag IS NOT NULL`)).rows[0]?.n ?? 0)
    : 0;
  const offboards = (await exists("workspace_offboards"))
    ? ((await db.query(
        `SELECT workspace_id::text AS workspace_id, user_id::text AS user_id, kind, attempts, error FROM financial_products.workspace_offboards WHERE status = 'failed' ORDER BY started_at`,
      )).rows as { workspace_id: string; user_id: string; kind: string; attempts: number; error: string | null }[])
    : [];
  // Workspaces and the identity provider's organizations: ones whose organization was deleted there (frozen until an
  // owner acts), backfills left part-way, and the reconcile worker stopped by its circuit breaker.
  const orgMissing = (await exists("workspaces"))
    ? ((await db.query(
        `SELECT id::text AS workspace_id, name, org_missing_at FROM financial_products.workspaces WHERE NOT benchmark AND org_missing_at IS NOT NULL AND archived_at IS NULL ORDER BY org_missing_at`,
      )).rows as { workspace_id: string; name: string; org_missing_at: string }[])
    : [];
  const backfillPending = (await exists("workspaces"))
    ? Number((await db.query(`SELECT count(*)::int AS n FROM financial_products.workspaces WHERE NOT benchmark AND org_sync = 'backfill' AND archived_at IS NULL`)).rows[0]?.n ?? 0)
    : 0;
  const orgSync = (await exists("org_sync_status"))
    ? (((await db.query(`SELECT last_run_at, last_ok_at, halted_at, halted_reason FROM financial_products.org_sync_status WHERE id = 1`)).rows[0] as
        | { last_run_at: string | null; last_ok_at: string | null; halted_at: string | null; halted_reason: string | null }
        | undefined) ?? null)
    : null;
  const rotatedOnOffboard = (await exists("audit_log"))
    ? Number((await db.query(`SELECT count(*)::int AS n FROM financial_products.audit_log WHERE action = 'webhook_secret_rotated_on_offboard' AND created_at > now() - make_interval(hours => $1)`, [hours])).rows[0]?.n ?? 0)
    : 0;
  // Risk registers (risk-register.ts): risks whose review date has passed and that aren't closed.
  const risks = (await exists("risk_register")) ? await overdueRiskReviews(db) : { count: 0, risks: [] };
  // Mynt's own risk models (risk-models.ts): ones past their next validation date and not retired.
  const riskModels = (await exists("risk_models")) ? await overdueRiskModelValidations(db) : null;
  // ...and the ones whose health isn't Healthy: a failed last validation, an overdue one, or none yet.
  const unhealthyModels = (await exists("risk_models")) && (await exists("risk_links")) ? await unhealthyRiskModels(db) : null;
  // App agreements' oversight audits past their due date and not closed (agreement-audits.ts): each flags its app.
  const agreementAudits = await overdueAgreementAudits({ db });
  // Service levels under app agreements missed and not resolved yet (agreement-slas.ts).
  const slaBreaches = await openSlaBreaches(db);
  // Production apps without a signed program agreement in force with a product's sponsor (an agreement ended or
  // expired after they got there, or signed only in the e-signature service's test mode: they stay in production,
  // flagged, and live keys aren't served those products; app-agreements.ts programAgreementCoverage, in SQL).
  const esignDocuments = await exists("app_agreement_documents");
  const appsMissingAgreements = (await exists("app_agreements")) && (await exists("app_promotions")) && (await exists("sponsorships"))
    ? ((await db.query(
        `WITH need AS (
           SELECT DISTINCT a.id AS app_id, a.name AS app_name, p.product_id, s.provider_entity_id
           FROM financial_products.apps a
           JOIN financial_products.app_promotions ap ON ap.app_id = a.id AND ap.stage = 'production'
           CROSS JOIN LATERAL unnest(a.product_ids) AS p(product_id)
           JOIN financial_products.sponsorships s ON s.product_id = p.product_id AND s.status = 'approved'
         )
         SELECT n.app_id::text AS app_id, n.app_name, count(*)::int AS missing FROM need n
         WHERE NOT EXISTS (
           SELECT 1 FROM financial_products.app_agreements g
           WHERE g.app_id = n.app_id AND g.kind = 'program' AND g.status = 'signed' AND g.counterparty_entity_id = n.provider_entity_id AND g.products ? n.product_id
             AND (g.effective_from IS NULL OR g.effective_from <= current_date) AND (g.effective_to IS NULL OR g.effective_to >= current_date)
             ${esignDocuments ? "AND NOT EXISTS (SELECT 1 FROM financial_products.app_agreement_documents d WHERE d.agreement_id = g.id AND d.test_mode AND d.completed_at IS NOT NULL)" : ""})
         GROUP BY n.app_id, n.app_name ORDER BY n.app_name LIMIT 50`,
      )).rows as { app_id: string; app_name: string; missing: number }[])
    : [];
  const attention = [
    ...(agreementAudits.audits ? [`agreement audits: ${agreementAudits.audits} overdue oversight audits (on ${agreementAudits.apps} apps): past their due date and not closed; the licence provider and the app's side see them in list_agreement_audits (overdue: true)`] : []),
    ...(slaBreaches.open ? [`agreement SLAs: ${slaBreaches.open} open SLA breach(es) on ${slaBreaches.agreements} app agreement(s): a service level missed and not resolved yet; both parties see them in list_agreement_slas`] : []),
    ...(appsMissingAgreements.length ? [`apps: ${appsMissingAgreements.length} production app(s) without a signed program agreement in force with a product's sponsor (ended or expired since they went live, or signed only in e-signature test mode, which isn't binding); they stay in production and their workspaces are told (get_workspace_attention), but live keys aren't served those products and their production checks fail until one is signed: ${appsMissingAgreements.map((a) => a.app_name).join(", ")}`] : []),
    ...(risks.count ? [`risks: ${risks.count} risk review(s) overdue (review date passed, not closed) on apps' or products' risk registers; their keepers review them with update_risk`] : []),
    ...(secretarial.count ? [`secretarial: ${secretarial.count} secretarial obligation(s) overdue at ${secretarial.entities.length} legal entit${secretarial.entities.length === 1 ? "y" : "ies"} (${secretarial.entities.map((e) => e.name).join(", ")}); corporate housekeeping, kept apart from product compliance, never blocking promotion. Their workspaces see them in get_workspace_attention`] : []),
    ...(entityDocs?.infected_uploads ? [`entity documents: ${entityDocs.infected_uploads} upload(s) in the last ${hours}h refused because the malware scan found something; see list_entity_drive_activity`] : []),
    ...(riskModels?.count ? [`risk models: ${riskModels.count} of Mynt's risk model(s) overdue for validation (next validation date passed, not retired): ${riskModels.models.map((m) => m.name).join(", ")}; record one with validate_risk_model`] : []),
    ...(unhealthyModels?.count ? [`risk models: ${unhealthyModels.count} of Mynt's risk model(s) not healthy (${unhealthyModels.models.map((m) => `${m.name}: ${m.health_words.toLowerCase()}`).join(", ")}); see list_risk_models`] : []),
    ...(offboards.length ? [`workspaces: ${offboards.length} offboarding(s) gave up after repeated failures (someone may keep access): retry_offboard once the provider is back`] : []),
    ...(orgMissing.length ? [`workspaces: ${orgMissing.length} workspace(s) frozen because their organization was deleted in the identity provider; their owners relink (relink_workspace_org) or archive (archive_workspace) them`] : []),
    ...(orgSync?.halted_at ? [`workspaces: the organization reconcile stopped itself (${orgSync.halted_reason}); nothing was changed. Check the identity provider; it resumes on its own once the numbers look normal`] : []),
    ...(backfillPending ? [`workspaces: ${backfillPending} workspace(s) part-way through getting an organization; run mynt clerk sync-workspaces --apply again`] : []),
    ...(rotatedOnOffboard ? [`workspaces: ${rotatedOnOffboard} webhook secret(s) rotated in the last ${hours}h because someone holding them left; their workspaces' owners must give receivers the new secret (rotate_webhook_secret)`] : []),
    ...(quota ? ["sandbox provider: the account's allowance is used up, so no build, agent run or hosted app can start; add billing in the provider's dashboard"] : []),
    ...Object.entries(agents).flatMap(([name, a]) => {
      const x = a as { failures: unknown[]; stuck: unknown[] };
      return [...(x.failures.length ? [`${name}: ${x.failures.length} failed in the last ${hours}h`] : []), ...(x.stuck.length ? [`${name}: ${x.stuck.length} running over ${stuck} min`] : [])];
    }),
    ...(imageStore.attention ? [imageStore.attention] : []),
    ...((hosting.failed_tenants as unknown[] | undefined)?.length ? [`hosting: ${(hosting.failed_tenants as unknown[]).length} VM(s) failed to provision`] : []),
    ...((hosting.stopped_apps as unknown[] | undefined)?.length ? [`hosting: ${(hosting.stopped_apps as unknown[]).length} app(s) stopped`] : []),
    ...((hosting.stuck_deploys as unknown[] | undefined)?.length ? [`hosting: ${(hosting.stuck_deploys as unknown[]).length} deploy(s) running over 45 min`] : []),
    ...(vendors.failed_conformance.length ? [`vendors: ${vendors.failed_conformance.length} conformance run(s) failed in the last ${hours}h`] : []),
    ...vendors.erroring_subscriptions.map((v) => `vendors: subscription ${v.subscription_id} erred on ${v.errors} of ${v.calls} calls`),
    ...(moneyNameMismatches.length ? [`vendors: service type(s) named as moving money but declared moves_money: false: ${moneyNameMismatches.join(", ")}`] : []),
    ...backups.attention,
    ...(poolFlags ? [`liquidity pools: ${poolFlags} settlement report(s) in the last ${hours}h refused for reporting more than was asked; see audit_log (pool_movement_over_settlement)`] : []),
    ...openPoolFlags.map((f) => `liquidity pools: ${f.n} open ${f.kind} flag(s) on real money: list_pool_flags, then resolve_pool_flag`),
    ...(changedTreasuries ? [`treasury pools: ${changedTreasuries} treasury(ies) whose program, upgrade authority or multisig changed since registration; Mynt stopped approving deposits to them until their builders register them again (list_pools shows program_flag)`] : []),
    ...(flaggedTreasuries ? [`treasury pools: ${flaggedTreasuries} devnet treasury(ies) whose attesters changed on chain; Mynt stopped approving deposits to them until their builders register them again (list_pools shows attesters_flag)`] : []),
    ...(solana.flagged_programs.length ? [`solana: ${solana.flagged_programs.length} mainnet program(s) flagged by the vulnerability database; review with list_program_flags`] : []),
    ...(solana.red_team_backend_missing ? [`solana: no mainnet review can start: ${solana.red_team_backend_missing}`] : []),
    ...(solana.reviews_awaiting_approval ? [`solana: ${solana.reviews_awaiting_approval} mainnet review(s) awaiting approval (list_mainnet_reviews)`] : []),
    ...(productHealth.stalled.length ? [`product health: ${productHealth.stalled.length} record(s) stalled against the chain; see list_product_health, and reanchor_product_health after a chain reset`] : []),
    ...(productHealth.overdue ? [`product health: ${productHealth.overdue} snapshot(s) past their deadline and not on chain; the RPC or the publisher's balance may be the cause`] : []),
    ...(workerIdle ? [`product health: ${productHealth.sponsored_products} sponsored product(s), but the worker ${productHealth.worker_last_ran ? `last ran ${productHealth.worker_last_ran}` : "has never run"} (it needs PRODUCT_HEALTH_PROGRAM_ID and MYNT_VAULT_KEY)`] : []),
    ...(covenants.paused_products ? [`covenants: ${covenants.paused_products} product(s) paused by a licence provider's rule; only that provider can release them (list_covenant_breaches)`] : []),
    ...(covenants.open_breaches ? [`covenants: ${covenants.open_breaches} open breach(es) on live figures (list_covenant_breaches)`] : []),
    ...(covenants.unknown_too_long ? [`covenants: ${covenants.unknown_too_long} rule(s) unknown past their limit: the figures behind them can't be measured`] : []),
    ...(covenants.open_breaches_alert_undelivered ? [`covenants: ${covenants.open_breaches_alert_undelivered} open breach(es) whose alert reached no webhook (list_covenant_breaches, list_firm_webhooks)`] : []),
    ...(covenants.blocked_webhooks ? [`covenants: ${covenants.blocked_webhooks} firm webhook(s) blocked: their creator can no longer receive covenant alerts, so a member with the licence-provider role must create them again (list_firm_webhooks)`] : []),
    ...(covenantTimerIdle ? [`covenants: ${covenants.active_rules} rule(s), but the covenant timer ${covenants.timer_last_ran ? `last ran ${covenants.timer_last_ran}` : "has never run"}`] : []),
  ];
  return { attention: attention.length ? attention : ["Nothing needs attention"], window_hours: hours, agents, hosting, vendors: { ...vendors, money_name_mismatches: moneyNameMismatches }, solana, product_health: productHealth, covenants, agreement_audits: { overdue: agreementAudits.audits, apps_flagged: agreementAudits.apps }, sla_breaches: { open: slaBreaches.open, agreements: slaBreaches.agreements }, workspaces: { failed_offboards: offboards, webhook_secrets_rotated_on_offboard: rotatedOnOffboard, org_missing: orgMissing, org_backfill_pending: backfillPending, org_sync: orgSync }, apps: { production_without_program_agreements: appsMissingAgreements }, risks: { overdue_reviews: risks.count, overdue: risks.risks }, risk_models: riskModels ? { overdue_validations: riskModels.count, overdue: riskModels.models, not_healthy: unhealthyModels ? unhealthyModels.count : null, unhealthy: unhealthyModels ? unhealthyModels.models : null } : null, backups: backups.section, entity_documents: entityDocs, secretarial: { overdue: secretarial.count, entities: secretarial.entities }, confidential_host: confidentialHostStatus().status, image_store: imageStore };
}

export function registerOpsTools(server: McpServer, db: Db) {
  server.registerTool(
    "ops_status",
    {
      title: "What needs attention",
      description:
        "Admin: failures, stuck runs and this month's spend across builds, the product desk and its algorithm explorations, governance reviews and the connector, plus developers' hosting (VMs that failed, apps stopped or stuck deploying), vendors' services (failed conformance runs, subscriptions whose calls mostly fail), production apps left without a signed program agreement with a product's sponsor, risk reviews and Mynt's risk-model validations that are overdue, legal entities' secretarial obligations that are overdue (corporate housekeeping, never blocking promotion) and whether their document drives can store and scan uploads, and the server's Supabase backups (last run, off-site copy, last restore test). Also says which confidential host this server uses: the local one keeps keys sealed in the server's own process, attesting nothing. Read-only.",
      inputSchema: { hours: z.number().int().min(1).max(24 * 30).default(24) },
      annotations: { readOnlyHint: true },
    },
    async ({ hours }) => json(await opsStatus(db, { hours })),
  );
}
