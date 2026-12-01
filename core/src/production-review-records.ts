// What Mynt's records say about a build's production code review (production-reviews.ts): read here, from the tables
// alone, so the promotion checks (promotions.ts) read them without the service that runs reviews.
import type { Db } from "./db.js";

const T = "financial_products";
type Q = Pick<Db, "query">;
type Row = Record<string, unknown>;

export const PRODUCTION_REVIEW_STATUSES = ["queued", "running", "complete", "incomplete", "refused", "failed", "stopped"] as const;
export type ProductionReviewStatus = (typeof PRODUCTION_REVIEW_STATUSES)[number];
export const REVIEW_ACTIVE: ProductionReviewStatus[] = ["queued", "running"];
export const SEVERITIES = ["critical", "high", "medium", "low"] as const;
export type SeverityCounts = Record<(typeof SEVERITIES)[number], number>;

/** A report's counts by severity, or null when it has none: no report was written, so nothing was measured. */
export function reviewCounts(report: unknown): SeverityCounts | null {
  const c = report && typeof report === "object" ? (report as { counts?: unknown }).counts : null;
  if (!c || typeof c !== "object" || Array.isArray(c)) return null;
  const n = (k: string) => {
    const v = Number((c as Row)[k]);
    return Number.isFinite(v) && v > 0 ? Math.floor(v) : 0;
  };
  return { critical: n("critical"), high: n("high"), medium: n("medium"), low: n("low") };
}
export const seriousOf = (report: unknown) => {
  const c = reviewCounts(report);
  return c ? c.critical + c.high : 0;
};

// The two kinds of review kept in production_reviews. `production`: the full review a build needs before Production
// (the review tool's workflows, many agents). `staging`: a quick, cheap review for a build of an app that is an idea
// or in Staging (one reviewer over Mynt's fixed scope, its report checked by Mynt: staging-review.ts). A staging
// review NEVER counts as the production one: everything that gates Production reads kind 'production' only.
export const REVIEW_KINDS = ["production", "staging"] as const;
export type ReviewKind = (typeof REVIEW_KINDS)[number];
export const reviewKindOf = (review: Row | undefined | null): ReviewKind => (review?.kind === "staging" ? "staging" : "production");
export const REVIEW_KIND_LABELS: Record<ReviewKind, string> = { production: "Production code review", staging: "Staging code review" };

/** What a staging review was, in plain words, with Mynt's own figures once it has checked the report. */
export function stagingReviewWords(report?: unknown): string {
  const r = (report && typeof report === "object" ? report : {}) as { scope?: unknown; coverage?: { share?: unknown; lines_read?: unknown; source_lines?: unknown } };
  const items = Array.isArray(r.scope) ? r.scope.length : null;
  const c = r.coverage;
  const share = typeof c?.share === "number" ? `; it opened ${Math.floor(c.share * 1000) / 10}% of the source (${Number(c.lines_read)} of ${Number(c.source_lines)} lines), by Mynt's count` : "";
  return `one reviewer over Mynt's fixed scope${items ? ` of ${items} items` : ""}${share}`;
}

export interface ReviewStanding {
  // The PRODUCTION review that counts for this build: its complete one if it has one, else the latest asked for.
  // Never a staging review.
  review: Row | undefined;
  // The build's staging code review, if it has one (its complete one, else the latest): advisory, shown beside the
  // production one, and its verified critical and high findings are the build's open findings.
  staging: Row | undefined;
  // A Mynt admin's recorded exception for this build, with who gave it.
  waiver: (Row & { waived_by_name: string | null }) | undefined;
}

/** Where one build of an app stands: the review that counts for it, and any waiver. */
export async function reviewStanding(q: Q, appId: string, buildId: string): Promise<ReviewStanding> {
  const review = (
    await q.query(`SELECT * FROM ${T}.production_reviews WHERE app_id = $1 AND build_id = $2 AND kind = 'production' ORDER BY (status = 'complete') DESC, created_at DESC LIMIT 1`, [appId, buildId])
  ).rows[0] as Row | undefined;
  const staging = (
    await q.query(`SELECT * FROM ${T}.production_reviews WHERE app_id = $1 AND build_id = $2 AND kind = 'staging' ORDER BY (status = 'complete') DESC, created_at DESC LIMIT 1`, [appId, buildId])
  ).rows[0] as Row | undefined;
  const waiver = (
    await q.query(
      `SELECT w.*, u.name AS waived_by_name FROM ${T}.production_review_waivers w LEFT JOIN ${T}.users u ON u.id = w.waived_by WHERE w.app_id = $1 AND w.build_id = $2`,
      [appId, buildId],
    )
  ).rows[0] as ReviewStanding["waiver"];
  return { review, staging, waiver };
}
