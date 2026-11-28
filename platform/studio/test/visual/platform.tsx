// The visual harness's platform admin screens (/platform/…), in the platform admin's own shell
// (components/platform-shell.tsx), with the admin API answered from fixtures in the browser.
// The key vault and the operational settings are every key type and setting core lists, with their
// real wording (platform-fixtures.json), so the tables are as long and as wordy as production's.
import { PlatformSection } from "@/components/platform-view";
import type { AdminTab, Firm } from "@/lib/admin";
import { areaSignalsFrom, crossRisksFrom, type RegisterAreaData } from "@/lib/admin-risks";
import { benchmarkListFrom } from "@/lib/benchmarks";
import { esignStatusFrom } from "@/lib/esign-settings";
import { keyVaultFrom, settingsFrom } from "@/lib/platform-settings";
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

// ---- the admin API ----

/** What an /api/admin route answers in the harness; undefined for a path that isn't one of these. */
export function platformApi(path: string, url: string): unknown | undefined {
  if (path === "/api/admin/keys") return { vault: keyVaultFrom(fixtures.keys) };
  if (path === "/api/admin/settings") return { settings: settingsFrom(fixtures.settings), editable: true };
  if (path === "/api/admin/firms") return { firms: FIRMS };
  if (path === "/api/admin/risks") return register((new URL(url, "http://h").searchParams.get("area") as RiskArea | null) ?? "technology");
  if (path === "/api/admin/benchmarks") return { list: BENCHMARKS };
  if (path === "/api/admin/esign") return { settings: ESIGN };
  if (path === "/api/admin/risk-grading") return { grading: GRADING };
  return undefined;
}

// ---- screens ----

export type PlatformScreen = { path: string; query?: string; render: () => React.ReactNode };
const section = (tab: AdminTab, at: string, query?: string): PlatformScreen => ({ path: `/platform/${at}`, query, render: () => <PlatformSection tab={tab} id={null} /> });
export const PLATFORM_SCREENS: Record<string, PlatformScreen> = {
  "platform-keys": section("settings", "settings", "tab=keys"),
  "platform-operational": section("settings", "settings", "tab=operational"),
  "platform-esign": section("settings", "settings", "tab=esign"),
  "platform-grading": section("settings", "settings", "tab=risk-grading"),
  "platform-risk-register": section("risk-register", "risk-register", "tab=technology"),
  "platform-benchmarks": section("benchmarks", "benchmarks"),
  "platform-firms": section("firms", "firms"),
};
