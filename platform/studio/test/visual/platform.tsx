// The visual harness's platform admin screens (/platform/…), in the platform admin's own shell
// (components/platform-shell.tsx), with the admin API answered from fixtures in the browser.
// The key vault and the operational settings are every key type and setting core lists, with their
// real wording (platform-fixtures.json), so the tables are as long and as wordy as production's.
// A screen whose query has rows=<n> gets that many rows (the same fixtures over again, renamed): more than any window
// shows, so shoot.mjs can check that the rows scroll inside the table's box under a header row that stays put.
import { PlatformSection } from "@/components/platform-view";
import { adminOfferingsFrom, licencesFrom, opsFrom, serviceTypesFrom, workspaceDetailFrom, type AdminTab, type AdminWorkspace, type Firm } from "@/lib/admin";
import { auditEntriesFrom } from "@/lib/admin-audit";
import { areaSignalsFrom, crossRisksFrom, type RegisterAreaData } from "@/lib/admin-risks";
import { benchmarkDetailFrom, benchmarkListFrom } from "@/lib/benchmarks";
import * as firmArea from "@/lib/firm-area";
import { riskDetailFrom } from "@/lib/risk-detail";
import { modelDetailFrom, modelListFrom } from "@/lib/risk-models";
import * as vendorArea from "@/lib/vendor-area";
import { esignStatusFrom } from "@/lib/esign-settings";
import { keyVaultFrom, settingsFrom } from "@/lib/platform-settings";
import { reviewsFrom } from "@/lib/production-reviews";
import { gradingFrom } from "@/lib/risk-grading";
import { scoresFrom, type RiskArea, type RiskRow } from "@/lib/risk-register";

import fixtures from "./platform-fixtures.json";

const WS = "11111111-1111-4111-8111-111111111111";
const USER = "22222222-2222-4222-8222-222222222222";
const FIRM = "33333333-3333-4333-8333-333333333333";
const uuid = (n: number) => `${String(n).repeat(8).slice(0, 8)}-0000-4000-8000-${String(n).padStart(12, "0")}`;

// ---- Regulated firms ----

const member = (n: number, roles: string[]) => ({ id: uuid(n), name: `Person ${n}`, email: `person${n}@example.com`, roles });
const firm = (n: number, name: string, over: Partial<Firm> = {}): Firm => ({
  id: uuid(n),
  name,
  status: "active",
  legalForm: "company_private",
  country: "us",
  regions: ["us"],
  members: [member(n, ["license_provider"])],
  licences: [],
  awaitingReview: 0,
  types: ["license_provider"],
  createdAt: `2026-10-${String(n + 9).padStart(2, "0")}T10:00:00.000Z`,
  onboarding: { entityId: uuid(n), done: 7, total: 7, complete: true, next: null, checkPasses: true, readyToSponsor: true },
  ...over,
});
const FIRMS: Firm[] = [
  firm(1, "Harbor Bank, National Association", { awaitingReview: 2, members: [member(1, ["license_provider"]), member(11, ["license_provider"]), member(12, ["liquidity_provider"])], types: ["license_provider", "liquidity_provider"] }),
  firm(2, "Prairie Trust Company", { onboarding: { entityId: uuid(2), done: 3, total: 7, complete: false, next: { title: "Upload the firm's money transmitter licences for every state it serves", waiting: true }, checkPasses: false, readyToSponsor: false } }),
  firm(3, "Fast KYC Incorporated", { types: ["vendor"], members: [member(3, ["vendor"])], onboarding: null }),
  firm(4, "Cascade Capital Partners LLP", { types: ["liquidity_provider"], legalForm: "llp", members: [member(4, ["liquidity_provider"]), member(41, ["liquidity_provider"])], onboarding: null }),
  firm(5, "Juniper Community Credit Union", { status: "suspended", awaitingReview: null, onboarding: { entityId: uuid(5), done: 5, total: 7, complete: false, next: { title: "Sign the program agreement", waiting: false }, checkPasses: true, readyToSponsor: false } }),
  firm(6, "Northwind Studio", { types: ["builder"], members: [member(6, ["developer"])], onboarding: null }),
  firm(7, "A firm nobody has joined yet", { types: [], members: [], onboarding: undefined, country: null }),
];

// ---- Risk register ----

const scored = <T extends { likelihood: number; impact: number }>(r: T, mynt: Record<string, unknown> = {}) => ({ ...r, ...scoresFrom(mynt, r.likelihood, r.impact) });
const PARTIAL = { control: { effectiveness: "partial", note: null }, residual: { score: 5, level: "medium", level_name: "Medium", assessed: true, overridden: false } };
const risk = (n: number, title: string, likelihood: number, impact: number, over: Partial<RiskRow> = {}, mynt: Record<string, unknown> = {}) =>
  scored({ id: uuid(n), title, category: "security", riskArea: "technology", description: null, likelihood, impact, score: likelihood * impact, owner: null, mitigation: null, status: "open", reviewBy: null, overdue: false, ...over } as RiskRow, mynt) as RiskRow;
const OPS = {
  attention: ["hosting: 1 app(s) stopped", "liquidity pools: 1 open over_withdrawal flag(s) on real money: list_pool_flags, then resolve_pool_flag", "backups are on this server only; add an off-site bucket"],
  window_hours: 24,
  vendors: { failed_conformance: [{ offering: "Fast KYC", created_at: "2026-11-20T10:00:00.000Z" }] },
  apps: { production_without_program_agreements: [] },
  agreement_audits: { overdue: 0, apps_flagged: 0 },
  covenants: { open_breaches: 0 },
  product_health: { stalled: [] },
  backups: { offsite: "uploaded" },
};
const register = (area: RiskArea): RegisterAreaData => ({
  area,
  register: {
    available: true,
    canManage: true,
    overdue: 1,
    owners: [{ userId: USER, name: "Ada Admin" }],
    risks: [
      risk(1, "A sealed key is read outside a deploy and nobody is paged", 2, 5, { mitigation: "Rotate every key each quarter, keep them in the vault only, and page the on-call admin when one is read outside a deploy.", reviewBy: "2026-01-01", overdue: true }, PARTIAL),
      risk(2, "A staff laptop with a signed-in admin session is stolen", 1, 3, { owner: { userId: USER, name: "Ada Admin" }, status: "mitigating", mitigation: "Short sessions and a device lock policy." }),
      risk(3, "The sandbox provider has an outage during a production review", 3, 3, { category: "operational", owner: { userId: USER, name: "Ada Admin" }, reviewBy: "2026-12-15", mitigation: "A second sandbox provider is configured and can be switched to from Platform settings without a deploy." }),
      risk(4, "The database's off-site backup silently stops uploading", 2, 4, { category: "operational", reviewBy: "2027-01-10" }),
    ],
  },
  unassigned: { available: true, canManage: true, overdue: 0, owners: [], risks: [risk(9, "Something with no area yet", 1, 2, { category: "other", riskArea: null })] },
  cross: crossRisksFrom(
    {
      risks: [
        { id: "x1", subject_type: "app", subject_name: "Round-up savings", workspace_id: WS, title: "A customer's session is taken over on a shared device", category: "security", likelihood: 4, impact: 4, score: 16, inherent: { score: 16, level: "critical", level_name: "Critical" }, control: { effectiveness: "strong" }, residual: { score: 4, level: "low", level_name: "Low", assessed: true, overridden: true, likelihood: 1, impact: 4, override: { why: "Sessions are short-lived" } }, owner: { user_id: USER, name: "Dana" }, mitigation: "Short sessions", status: "open", review_by: "2026-12-01" },
        { id: "x2", subject_type: "product", subject_name: "Fixed deposit", firm_id: FIRM, title: "Security patches reach the ledger connector late", category: "operational", risk_area: "technology", score: 9, status: "mitigating" },
      ],
    },
    area,
  ),
  signals: areaSignalsFrom(area, OPS, []),
});

// ---- Agent benchmarks ----

const board = (over: Record<string, unknown> = {}) => ({ tasks: 3, passed: 1, failed: 1, infrastructure_failures: 1, harness_failures: 0, not_run: 0, waiting: 0, scored: 2, pass_rate: 0.5, pass_rate_note: null, cost_usd: 1.3, cost_note: null, median_duration_ms: 61000, duration_note: null, ...over });
const run = (n: number, over: Record<string, unknown> = {}) => ({ id: uuid(n), agent: "coding", label: "After the secure skill change", task_set: "coding.v1.json", task_set_version: 1, status: "finished", stop_reason: null, cap_usd: 20, charged_usd: 1.3, model: "claude-opus-5-5", workspace_revisions: {}, source_commit: null, source_commit_note: "Not recorded: the server wasn't running from a git checkout", started_by: "Ada Admin", created_at: "2026-11-27T10:00:00.000Z", finished_at: "2026-11-27T10:30:00.000Z", scoreboard: board(), ...over });
const AGENTS = [
  { agent: "coding", task_set: "coding.v1.json", version: 1, title: "App builds on the starter ideas", description: "Eight app builds, each from one of the starter ideas, checked by Mynt's own verification.", tasks: 8, model: "claude-opus-5-5", max_task_usd: 10, ready: true, why_not: null, needs: ["A sandbox host with allowance left, the agents' model backend, and PUBLIC_URL.", "A GitHub App installation the benchmark account can push to."], budget: { tasks: 8, per_task_ceiling_usd: 10, set_ceiling_usd: 80, cap_usd: 25, fits_whole_set: false, tasks_covered_in_full: 2, can_start: true, note: "The whole set could cost up to US$80 (8 task(s) at up to US$10 each), more than the cap of US$25. The cap is sure to cover 2 task(s) in full: pick up to 2, or raise BENCHMARK_CAP_USD in Platform settings." }, task_list: ["two-key-household-fund", "tax-refund-split", "closing-date-cd", "payroll-buffer"].map((id) => ({ id, label: `The ${id} app` })) },
  { agent: "product-desk", task_set: "product-desk.v1.json", version: 1, title: "Feasibility models", description: "Six product ideas, each modelled for feasibility.", tasks: 6, model: "claude-opus-5-5", max_task_usd: 5, ready: true, why_not: null, needs: ["Nothing else: no repository."], budget: { tasks: 6, per_task_ceiling_usd: 5, set_ceiling_usd: 30, cap_usd: 25, fits_whole_set: false, tasks_covered_in_full: 5, can_start: true, note: "The whole set could cost up to US$30 (6 task(s) at up to US$5 each), more than the cap of US$25. The cap is sure to cover 5 task(s) in full." }, task_list: ["d1", "d2", "d3"].map((id) => ({ id, label: id })) },
  { agent: "program-audit", task_set: "program-audit.v1.json", version: 1, title: "Solana programs", description: "Four programs with planted findings.", tasks: 4, model: null, max_task_usd: null, ready: false, why_not: "Program-audit benchmarks can't run yet: the audit sandbox image isn't built on this Mynt", needs: ["Not runnable yet."], budget: { tasks: 4, per_task_ceiling_usd: null, set_ceiling_usd: null, cap_usd: 25, fits_whole_set: false, tasks_covered_in_full: 0, can_start: false, note: "Not measured: this agent's per-task cap isn't set on this Mynt" }, task_list: [] },
];
const BENCHMARKS = benchmarkListFrom({
  runs: [run(1), run(2, { label: null, agent: "product-desk", status: "running", finished_at: null, scoreboard: board({ pass_rate: null, pass_rate_note: "Not measured: no task has finished", cost_usd: null, cost_note: "Not measured: no task has a recorded cost" }) }), run(3, { label: "Baseline before the scaffold change", status: "stopped", stop_reason: "Stopped by Ada Admin" })],
  agents: AGENTS,
  cap: { max_usd_per_run: 25 },
  records: null,
});

// ---- Platform settings: E-signature and Risk grading ----

const ESIGN = esignStatusFrom({
  providers: ["signwell"],
  provider: "signwell",
  configured: true,
  vault_ready: true,
  key: { set: true, source: "studio", set_at: "2026-11-23T10:00:00.000Z", set_by: "Ada Admin" },
  webhook: { registered: true, source: "studio", registered_at: "2026-11-23T10:00:01.000Z", callback_url: "https://mynt.example/esign/webhook", can_register: true },
  test_mode: { on: true, source: "studio" },
  last_event_at: null,
});
const BANDS = [
  { level: "low", from: 1, to: 4 },
  { level: "medium", from: 5, to: 9 },
  { level: "high", from: 10, to: 14 },
  { level: "critical", from: 15, to: 25 },
];
const row4 = (v: string[]) => ({ none: v[0], weak: v[1], partial: v[2], strong: v[3] });
const RULES = {
  levels: { low: "Low", medium: "Medium", high: "High", critical: "Critical" },
  inherent_bands: BANDS,
  residual_bands: BANDS,
  residual_method: "reduce",
  reduce: { none: 0, weak: 0.25, partial: 0.5, strong: 0.75 },
  matrix: { low: row4(["low", "low", "low", "low"]), medium: row4(["medium", "medium", "low", "low"]), high: row4(["high", "high", "medium", "low"]), critical: row4(["critical", "critical", "high", "medium"]) },
};
const GRADING = gradingFrom({
  version: 2,
  grading: RULES,
  method_in_words: "Residual = inherent × (1 − the control's reduction).",
  history: [
    { version: 2, grading: null, note: "Partial controls count for less, after the third-quarter review of how controls performed", restored_from: null, residuals_changed: 2, created_by: { name: "Ada Admin" }, created_at: "2026-11-20T10:00:00.000Z" },
    { version: 1, grading: RULES, note: "Mynt's defaults", restored_from: null, residuals_changed: null, created_by: null, created_at: "2026-11-10T10:00:00.000Z" },
  ],
});

// ---- many rows, and the pages the fixtures above don't cover ----

const MANY = 60;
const many = <T,>(n: number, make: (i: number) => T): T[] => Array.from({ length: n }, (_, i) => make(i + 1));
/** The rows a screen asked for (rows=<n> in its query), or none. */
const rowsAsked = () => Number(new URLSearchParams((globalThis as unknown as { __visualQuery?: string }).__visualQuery ?? "").get("rows") ?? 0);
/** `list` over again until there are `n`, each copy renamed by `rename`. */
const repeated = <T,>(list: T[], n: number, rename: (row: T, copy: number) => T): T[] => (n > list.length ? many(n, (i) => (i <= list.length ? list[i - 1] : rename(list[(i - 1) % list.length], Math.floor((i - 1) / list.length)))) : list);

const day = (i: number) => `2026-${String(1 + (i % 11)).padStart(2, "0")}-${String(1 + (i % 27)).padStart(2, "0")}T10:00:00.000Z`;
const WORKSPACES: AdminWorkspace[] = many(MANY, (i) => ({ id: uuid(i), name: i % 7 === 0 ? `A workspace with a long name that is cut short in its row, number ${i}` : `Workspace ${i}`, personal: i % 5 === 0, status: i % 9 === 0 ? "suspended" : "active", owner: { id: USER, name: `Owner ${i}`, email: `owner${i}@example.com` } as AdminWorkspace["owner"], members: i % 6, apps: i % 4, createdAt: day(i) }));
const WORKSPACE = workspaceDetailFrom({
  workspace: { id: uuid(1), name: "Workspace 1", status: "active", owner: { id: USER, name: "Owner 1", email: "owner1@example.com" }, members: 40, apps: 2, created_at: day(1) },
  members: many(40, (i) => ({ user_id: uuid(i), name: `Person ${i}`, email: `person${i}@example.com`, role: i === 1 ? "owner" : "member", joined_at: day(i) })),
  apps: [],
  invitations: [],
  activity: many(40, (i) => ({ id: uuid(i), action: "member.invited", target: `person${i}@example.com`, actor: "Owner 1", created_at: day(i) })),
});
const AUDIT = auditEntriesFrom(many(MANY, (i) => ({ id: uuid(i), created_at: day(i), action: i % 3 ? "platform_key.set" : "workspace.created", class: "security", actor_id: USER, actor_email: "ada@example.com", target: i % 3 ? "FREESTYLE_API_KEY" : uuid(i), details: { note: `Entry ${i}` } })));
const OVERVIEW = opsFrom({
  attention: OPS.attention,
  window_hours: 24,
  agents: { builds: { failures: [{}], stuck: [], spend_this_month_usd: 412.5 }, desk: { failures: [], stuck: [], spend_this_month_usd: 31 }, reviews: { failures: [], stuck: [{}], spend_this_month_usd: 96.4 } },
  hosting: { tenants: { running: 12, stopped: 1 }, failed_tenants: [], apps: { running: 20 }, stopped_apps: [{}], stuck_deploys: [] },
  backups: { offsite: "uploaded" },
});
const SERVICE_TYPES = serviceTypesFrom(many(40, (i) => ({ region: "US", key: `service_${i}`, name: `Service type ${i}`, category: "identity", description: "What the service does, in a sentence that is long enough to need its details.", consent_purpose: "identity_verification", moves_money: i % 2 === 0, fills: [], updated_at: day(i) })));
const OFFERINGS = adminOfferingsFrom(many(40, (i) => ({ offering_id: uuid(i), name: `Offering ${i}`, vendor: "Fast KYC Incorporated", vendor_entity_id: uuid(3), region: "US", service_type: { key: `service_${i}`, name: `Service type ${i}`, category: "identity" }, status: i % 4 ? "listed" : "draft", conformance: { passed: i % 3 !== 0, at: day(i) }, live_available: i % 2 === 0 })));
const LICENCES = licencesFrom(many(40, (i) => ({ id: uuid(i), entity_id: uuid(1 + (i % 5)), entity: FIRMS[i % 5].name, region: "US", regulator_id: "nydfs", license_id: "state_mtl", jurisdiction: "us-ny", registration_number: `MT-${i}`, valid_from: "2026-01-01", valid_to: "2027-01-01", status: i % 4 ? "verified" : "pending", review_note: null, created_at: day(i) })));
const REVIEWS = reviewsFrom({
  reviews: many(40, (i) => ({ id: uuid(i), app_id: "a1", build_id: uuid(200 + i), status: i % 3 ? "complete" : "incomplete", findings: i % 3 ? { critical: 0, high: 0, medium: 1, low: 2 } : null, coverage: null, cost_usd: i % 3 ? 21.25 : null, seconds: 4290, limits: { workflows: ["execute-scr"], minutes: 180, cap_usd: 60, model: "claude-sonnet-5-5" }, requested_by: { id: USER, name: "Ada Admin" }, created_at: day(i) })),
  waivers: [],
  limits: { workflows: ["execute-scr"], model: "claude-sonnet-5-5", minutes: 180, cap_usd: 60, workspace_monthly_reviews: 4, workspace_monthly_usd: 200 },
  available: true,
  builds: [],
  can_request: true,
});
const MODEL = (i: number) => ({
  id: uuid(i),
  risk_area: "technology",
  status: i % 5 ? "active" : "draft",
  version: 2,
  name: `Model ${i}: what it measures`,
  purpose: "Whether the thing it watches stays inside its limits",
  method: "A ratio of two measured figures, compared with its thresholds",
  inputs: many(8, (j) => ({ name: `input_${j}`, description: "Where the figure comes from and what it counts", source: "ledger" })),
  outputs: many(4, (j) => ({ name: `output_${j}`, description: "What the model says" })),
  thresholds: many(6, (j) => ({ name: `threshold_${j}`, value: j, meaning: "Below it, new commitments pause until someone reviews" })),
  owner: { user_id: USER, name: "Ada Admin" },
  validation: { last_validated_at: day(i), validated_by: { user_id: USER, name: "Ada Admin" }, outcome: "passed", notes: "Back-tested", next_validation_due: "2027-03-01", overdue: false },
  retired: null,
  health: "healthy",
  health_words: "Healthy",
  linked_risks: i % 3,
});
const MODELS = modelListFrom({ models: many(40, MODEL), counts: { draft: 8, active: 32, retired: 0, overdue: 0 } });
const MODEL_DETAIL = modelDetailFrom({
  model: MODEL(1),
  versions: many(30, (i) => ({ version: i, name: "Model 1: what it measures", purpose: "p", method: "m", inputs: [], outputs: [], thresholds: [], change_note: `Change ${i}`, created_by: { user_id: USER, name: "Ada Admin" }, created_at: day(i) })),
  validations: many(30, (i) => ({ id: uuid(i), version: 2, outcome: "passed", notes: `Validation ${i}`, next_validation_due: "2027-03-01", validated_by: { user_id: USER, name: "Ada Admin" }, validated_at: day(i) })),
  linked: [],
});
const RISK_DETAIL = riskDetailFrom({
  subject: { type: "platform", id: "mynt", name: "Mynt platform" },
  can_manage: true,
  risk: { id: uuid(1), subject_type: "platform", subject_id: "mynt", title: "Ledger outage", category: "operational", risk_area: "technology", description: null, likelihood: 4, impact: 5, score: 20, level: "critical", inherent: { likelihood: 4, impact: 5, score: 20, level: "critical", level_name: "Critical" }, control: { effectiveness: "partial", words: "Partial", note: "Failover tested monthly" }, residual: { score: 10, level: "high", level_name: "High", assessed: true, overridden: false, likelihood: null, impact: null, override: null, words: "10 (High)" }, owner: { user_id: USER, name: "Ada Admin" }, mitigation: "Second region", status: "mitigating", review_by: "2027-01-01", overdue: false },
  scoring: {
    grading_version: 2,
    impact: { recorded: 5, average: 4.5, formula: "Impact is scored 1 (negligible) to 5 (severe) by the risk's keeper; these factors explain it.", factors: many(12, (i) => ({ id: uuid(i), kind: "impact", name: `Impact factor ${i}`, score: 1 + (i % 5), rationale: "Why it scores what it does", source: null })) },
    likelihood: { recorded: 4, average: null, formula: "Likelihood is scored 1 (rare) to 5 (almost certain) by the risk's keeper.", factors: many(12, (i) => ({ id: uuid(100 + i), kind: "likelihood", name: `Likelihood factor ${i}`, score: 1 + (i % 5), rationale: null, source: null })) },
    control: { recorded: "partial", average: 3, formula: "Control effectiveness is none, weak, partial or strong.", factors: [] },
  },
  treatments: many(30, (i) => ({ id: uuid(i), title: `Treatment task ${i}`, owner: null, due: "2027-02-01", overdue: false, status: "doing", progress_note: null, effectiveness: "not_assessed", effectiveness_note: null, done_at: null })),
  treatment_due: "2027-02-01",
  controls: [],
  links: [],
  history: many(40, (i) => ({ at: day(i), action: "update_risk", actor: { user_id: USER, name: "Ada Admin" }, what: `Change ${i}`, changes: {}, note: null, score: { before: { inherent: 20, control: null, residual: 20 }, after: { inherent: 20, control: "partial", residual: 10 } } })),
});
const RUN_DETAIL = benchmarkDetailFrom({
  run: run(1),
  scoreboard: board(),
  tasks: many(40, (i) => ({ task_id: `task-${i}`, status: i % 3 ? "passed" : "failed", failure_class: i % 3 ? null : "agent", failed_check: i % 3 ? null : "secrets_scan", detail: i % 3 ? null : "failed: Not production-ready: secrets_scan (gitleaks: 1 leak)", checks: [{ name: "tests", status: "pass" }], cap_usd: 10, cost_usd: 0.6, cost_parts: { agent_model: 0.5, sandboxes: 0.1, mynt_audit: null }, cost_note: null, duration_ms: 61000 })),
});

// My firm and My services (the studio's own pages, on the same AdminList).
const LIC = (i: number) => uuid(500 + i);
const step = (key: string, status: string, extra: Record<string, unknown> = {}) => ({ key, title: key, status, detail: `${key} in words.`, tool: null, by: "firm", informational: false, facts: {}, ...extra });
const MY_FIRM = {
  onboarding: firmArea.fromOnboarding({
    entity: { id: FIRM, name: "Partner Trust", status: "active" },
    steps: [step("firm_registered", "done", { title: "Your firm is registered with Mynt", by: "admin" }), step("firm_facts", "next", { title: "Firm facts for the real-company check", tool: "set_entity_facts" }), step("licences_registered", "not_started", { title: "Register your licences", tool: "register_license" })],
    progress: { done: 1, total: 3, next: { key: "firm_facts", title: "Firm facts for the real-company check", status: "next", tool: "set_entity_facts" }, complete: false },
    ready_to_sponsor: false,
    checks: [],
  }),
  firm: firmArea.fromFirm({ id: FIRM, name: "Partner Trust", status: "active", regions: ["US"], identifiers: [], members: [{ id: "u1", name: "Lena", email: "lena@example.com" }], licenses: [], parties: [], reconciliation: { licences: [] } }),
  licences: firmArea.fromLicences({ licences: many(40, (i) => ({ id: LIC(i), region: "US", regulator_id: "nydfs", license_id: "state_mtl", jurisdiction: "us-ny", registration_number: `MT-${i}`, status: i % 4 ? "verified" : "pending", in_force: i % 4 !== 0, covers: ["us-ny"], sponsorships: [] })) }),
  requests: firmArea.fromSponsorships([]),
  sponsored: firmArea.fromSponsorships([]),
  licenceTypes: [{ region: "US", regulatorId: "nydfs", regulator: "NYDFS", id: "state_mtl", name: "State licence", perJurisdiction: true, jurisdictions: ["us-ny", "us-ca"] }],
};
const MY_SERVICES = {
  onboarding: vendorArea.fromOnboarding({
    entity: { id: FIRM, name: "KYC Works", status: "active" },
    firm_steps: [step("firm_registered", "done", { title: "Your firm is registered with Mynt", by: "admin" }), step("first_service", "done", { tool: "create_vendor_offering" })],
    offerings: [],
    progress: { done: 2, total: 2, next: null, complete: true },
  }),
  offerings: vendorArea.fromMyOfferings(many(40, (i) => ({ id: uuid(700 + i), name: `Service ${i}`, region: "US", service_type: "identity_verification", status: i % 3 ? "listed" : "draft", test_base_url: "https://test.example.com", live_base_url: null, price: { amount: 0.4, currency: "USD", per: "call" }, sla_notes: "", licence_ids: [], requires_credential: true, terms: null, last_conformance: { passed: true, at: day(i) }, subscribers: i % 5 }))),
  serviceTypes: vendorArea.serviceTypeOptions([{ region: "US", key: "identity_verification", name: "Identity verification", category: "identity", vendor_licences: [] }]),
  licences: vendorArea.licenceOptions({ licenses: [] }),
};

// ---- the admin API ----

/** What an /api/admin route answers in the harness; undefined for a path that isn't one of these. */
export function platformApi(path: string, url: string): unknown | undefined {
  const n = rowsAsked();
  if (path === "/api/admin/keys") return { vault: keyVaultFrom({ ...fixtures.keys, keys: repeated(fixtures.keys.keys, n, (k, c) => ({ ...k, type: `${k.type}_${c}`, label: `${k.label}, copy ${c}` })) }) };
  if (path === "/api/admin/settings") return { settings: settingsFrom({ settings: repeated(fixtures.settings.settings, n, (s, c) => ({ ...s, key: `${s.key}_${c}` })) }), editable: true };
  if (path === "/api/admin/firms") return { firms: repeated(FIRMS, n, (f, c) => ({ ...f, id: uuid(1000 + c * 10 + FIRMS.indexOf(f)), name: `${f.name}, branch ${c}` })) };
  if (path.startsWith("/api/admin/firms/")) return { firm: { ...FIRMS[0], members: many(40, (i) => member(i, ["license_provider"])) }, offerings: null, products: null, onboarding: null };
  if (path === "/api/admin/workspaces") return { workspaces: WORKSPACES, total: WORKSPACES.length };
  if (path.startsWith("/api/admin/workspaces/")) return { detail: WORKSPACE };
  if (path === "/api/admin/licences") return { licences: LICENCES };
  if (path === "/api/admin/production-reviews") return { reviews: REVIEWS };
  if (path === "/api/admin/audit") return { entries: AUDIT, limit: 500 };
  if (path === "/api/admin/overview") return { ops: OVERVIEW };
  if (path === "/api/admin/vendors") return { serviceTypes: SERVICE_TYPES, offerings: OFFERINGS, firms: [] };
  if (path === "/api/admin/risk-models") return { area: "technology", models: MODELS, owners: [], productModels: null };
  if (path.startsWith("/api/admin/risk-models/")) return { detail: MODEL_DETAIL, owners: [], riskChoices: null };
  if (path.startsWith("/api/admin/risks/")) return { detail: RISK_DETAIL, owners: [], linkChoices: {} };
  if (path.startsWith("/api/admin/benchmarks/")) return { detail: RUN_DETAIL, comparison: null };
  // The same risk, as an app's own: its details open in a side sheet from the app's Security & risk tab.
  if (/^\/api\/apps\/[^/]+\/risks\/[^/]+$/.test(path)) return { detail: RISK_DETAIL, owners: [], linkChoices: {} };
  if (path === "/api/firm") return MY_FIRM;
  if (path === "/api/vendor") return MY_SERVICES;
  if (path === "/api/admin/risks") return register((new URL(url, "http://h").searchParams.get("area") as RiskArea | null) ?? "technology");
  if (path === "/api/admin/benchmarks") return { list: BENCHMARKS };
  if (path === "/api/admin/esign") return { settings: ESIGN };
  if (path === "/api/admin/risk-grading") return { grading: GRADING };
  return undefined;
}

// ---- screens ----

export type PlatformScreen = { path: string; query?: string; render: () => React.ReactNode };
const section = (tab: AdminTab, at: string, query?: string, id: string | null = null): PlatformScreen => ({ path: `/platform/${at}${id ? `/${id}` : ""}`, query, render: () => <PlatformSection tab={tab} id={id} /> });
export const PLATFORM_SCREENS: Record<string, PlatformScreen> = {
  "platform-keys": section("settings", "settings", "tab=keys"),
  "platform-operational": section("settings", "settings", "tab=operational"),
  "platform-esign": section("settings", "settings", "tab=esign"),
  "platform-grading": section("settings", "settings", "tab=risk-grading"),
  "platform-risk-register": section("risk-register", "risk-register", "tab=technology"),
  "platform-benchmarks": section("benchmarks", "benchmarks"),
  "platform-firms": section("firms", "firms"),
  // More rows than any window shows.
  "platform-keys-many": section("settings", "settings", `tab=keys&rows=${MANY}`),
  "platform-operational-many": section("settings", "settings", `tab=operational&rows=${MANY}`),
  "platform-firms-many": section("firms", "firms", `rows=${MANY}`),
  // The other sections, and the detail pages (a metadata card, tabs, and the tab's table in the same box).
  "platform-overview": section("overview", ""),
  "platform-workspaces": section("workspaces", "workspaces"),
  "platform-workspace": section("workspaces", "workspaces", undefined, uuid(1)),
  "platform-firm": section("firms", "firms", undefined, uuid(1)),
  "platform-vendors": section("vendors", "vendors"),
  "platform-audit": section("audit", "audit"),
  "platform-reviews": section("audit", "audit", "tab=reviews"),
  "platform-licences": section("firms", "firms", "tab=licences"),
  "platform-risk-models": section("risk-models", "risk-models", "tab=technology"),
  "platform-risk-model": section("risk-models", "risk-models", undefined, uuid(1)),
  "platform-risk": section("risk-register", "risk-register", undefined, uuid(1)),
  "platform-run": section("benchmarks", "benchmarks", undefined, uuid(1)),
};
