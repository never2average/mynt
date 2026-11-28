"use client"

// Admin → Firms → Licences (/platform/firms?tab=licences; it was a section of its own): every licence firms
// registered (list_license_reviews), opening on the ones waiting for review, each with its firm (a link to the firm's
// page). A row shows the firm, the licence, its regulator, when it runs out and its review (region and number give
// way on a narrow page); a click on it, or View details in its actions menu, opens its details (LicencePeek: every
// field, and the review note). The menu's other items each open a sheet: Verify licence, Reject licence or Suspend
// licence (review_license), after checking it against the regulator's public register; a rejection or suspension
// says why. Only verified, in-date licences let a firm publish products. The same menu, details and sheet are on each
// firm's own Licences tab (components/admin-firms.tsx). Server-renderable.
import Link from "next/link"
import { useCallback, useEffect, useMemo, useState } from "react"

import { ACTIONS, AdminList, AdminNotReady, AdminPeek, AdminSheet, AdminTable, Clip, Field, fieldClass, HIDE, RowActions, useAdminAction, useAdminData, type RowAction } from "@/components/admin-kit"
import { KpiRow } from "@/components/charts"
import { Panel } from "@/components/dashboard-panels"
import { downloadCsv } from "@/components/licences-view"
import { matches, usePaged } from "@/components/list-layout"
import { StatusDot } from "@/components/promotion-view"
import { Button } from "@/components/ui/button"
import { adminHref, adminIdOk, csvOf, dateOf, words, type AdminLicence } from "@/lib/admin"
import type { Kpi } from "@/lib/dashboard-visual"

export type Decision = "verified" | "rejected" | "suspended"
export const DECISION_LABELS: Record<Decision, string> = { verified: "Verify licence", rejected: "Reject licence", suspended: "Suspend licence" }
// What a licence in each review status can be moved to.
export const decisionsFor = (status: string): Decision[] => (status === "pending" ? ["verified", "rejected"] : status === "verified" ? ["suspended"] : status === "suspended" ? ["verified"] : [])
const STATUSES = ["pending", "verified", "rejected", "suspended"] as const

export function LicenceStatus({ status }: { status: string }) {
  const tone = status === "verified" ? "green" : status === "pending" ? "amber" : status === "rejected" ? "red" : "gray"
  return <StatusDot tone={tone} label={status === "pending" ? "Waiting for review" : words(status)} data-licence-status={status} />
}

const reviewWords = (status: string) => (status === "pending" ? "Waiting for review" : words(status))
const regionWords = (l: AdminLicence) => `${l.region}${l.jurisdiction ? ` · ${l.jurisdiction.toUpperCase()}` : ""}`
const licenceName = (l: AdminLicence) => (l.firm ? `${l.firm}'s ${l.licenceType}` : l.licenceType)

/** A licence's review actions, each opening the review sheet; none when its status has no next step. Rejecting and
 * suspending are the destructive ones. */
export const licenceActions = (licence: AdminLicence, onAct: (decision: Decision) => void): RowAction[] =>
  decisionsFor(licence.status).map((d) => ({ label: DECISION_LABELS[d], onSelect: () => onAct(d), destructive: d !== "verified", attrs: { "data-review": d } }))

/** A licence's actions menu: View details, then its review actions. */
export function LicenceActions({ licence, onAct, onView }: { licence: AdminLicence; onAct: (decision: Decision) => void; onView: () => void }) {
  return <RowActions name={licenceName(licence)} actions={[{ label: "View details", onSelect: onView, attrs: { "data-view-licence": licence.id } }, ...licenceActions(licence, onAct)]} />
}

/** A licence's details, opened from its row: every field, the review note in full, and its review actions. */
export function LicencePeek({ licence, onClose, onAct }: { licence: AdminLicence | null; onClose: () => void; onAct: (licence: AdminLicence, decision: Decision) => void }) {
  return (
    <AdminPeek
      open={licence !== null}
      id="licence"
      title={licence?.licenceType ?? ""}
      status={licence ? reviewWords(licence.status) : ""}
      facts={
        licence
          ? [
              ["Firm", <LicenceFirm key="f" licence={licence} />],
              ["Regulator", licence.regulator],
              ["Region", licence.region],
              ["Jurisdiction", licence.jurisdiction?.toUpperCase() ?? "—"],
              ["Number", licence.number ?? "—"],
              ["Valid from", dateOf(licence.validFrom)],
              ["Valid to", dateOf(licence.validTo)],
              ["Registered", dateOf(licence.createdAt)],
            ]
          : []
      }
      notes={licence ? [["Review note", licence.reviewNote]] : []}
      actions={licence ? licenceActions(licence, (d) => onAct(licence, d)) : []}
      onClose={onClose}
    />
  )
}

/** The firm a licence belongs to, as a link to its page in Firms (on its Licences tab); its name alone when Mynt gave no id. */
export function LicenceFirm({ licence }: { licence: AdminLicence }) {
  const name = licence.firm ?? "—"
  if (!adminIdOk("firms", licence.entityId)) return <>{name}</>
  return (
    <Link href={`${adminHref("firms", licence.entityId)}?tab=licences`} className="underline-offset-4 hover:underline" title={name} onClick={(e) => e.stopPropagation()} data-licence-firm={licence.entityId}>
      {name}
    </Link>
  )
}

export function ReviewLicenceSheet({ licence, decision, onClose, onDone, fetcher }: { licence: AdminLicence | null; decision: Decision | null; onClose: () => void; onDone: () => void; fetcher?: typeof fetch }) {
  const { busy, error, result, run, reset } = useAdminAction(fetcher)
  const [note, setNote] = useState("")
  useEffect(() => {
    reset()
    setNote("")
  }, [licence, decision, reset])
  const needsNote = decision !== "verified"
  return (
    <AdminSheet
      id="review-licence"
      open={licence !== null && decision !== null}
      onClose={onClose}
      title={decision ? DECISION_LABELS[decision] : "Review licence"}
      description="Check it against the regulator's public register first. The firm sees your decision and note."
      error={error}
      result={result}
    >
      {licence && decision && (
        <form
          className="flex flex-col gap-3"
          data-review-licence-form
          onSubmit={async (e) => {
            e.preventDefault()
            const r = await run(`/api/admin/licences/${encodeURIComponent(licence.id)}`, { decision, ...(note.trim() ? { note: note.trim() } : {}) })
            if (r?.ok) onDone()
          }}
        >
          <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
            <dt className="text-muted-foreground">Firm</dt>
            <dd>{licence.firm ?? "—"}</dd>
            <dt className="text-muted-foreground">Licence</dt>
            <dd>{licence.licenceType}</dd>
            <dt className="text-muted-foreground">Regulator</dt>
            <dd>{licence.regulator}</dd>
            <dt className="text-muted-foreground">Number</dt>
            <dd>{licence.number ?? "—"}</dd>
            <dt className="text-muted-foreground">Valid</dt>
            <dd>
              {dateOf(licence.validFrom)} to {dateOf(licence.validTo)}
            </dd>
          </dl>
          <Field label={needsNote ? "Why" : "Note (optional)"}>
            <textarea className={`${fieldClass} min-h-20`} value={note} onChange={(e) => setNote(e.target.value)} maxLength={2000} required={needsNote} data-review-note />
          </Field>
          <div>
            <Button type="submit" variant={decision === "verified" ? "default" : "destructive"} disabled={busy || (needsNote && note.trim().length < 3) || result !== null} data-review-submit={decision}>
              {busy ? "Saving…" : DECISION_LABELS[decision]}
            </Button>
          </div>
        </form>
      )}
    </AdminSheet>
  )
}

export const LICENCES_HEAD = ["Firm", "Licence", "Regulator", "Region", "Number", "Valid to", "Review", ACTIONS] as const
// Region, then the number, give way on a narrow page; both are in the licence's details.
const LICENCES_COLS = ["w-[22%]", null, null, `w-24 ${HIDE.wider}`, HIDE.widest, "w-28", "w-44", null] as const

export function licenceKpis(licences: AdminLicence[]): Kpi[] {
  const k = (key: string, label: string, value: number, note: string): Kpi => ({ key, label, value, unit: "count", delta: null, spark: null, note })
  return [
    k("pending", "Waiting for review", licences.filter((l) => l.status === "pending").length, "Check against the register"),
    k("verified", "Verified", licences.filter((l) => l.status === "verified").length, "Firms may rely on them"),
    k("rejected", "Rejected", licences.filter((l) => l.status === "rejected").length, "Not accepted"),
    k("suspended", "Suspended", licences.filter((l) => l.status === "suspended").length, "Products re-checked"),
  ]
}

export function LicencesAdminView({ licences, onChanged = () => undefined }: { licences: AdminLicence[]; onChanged?: () => void }) {
  const [query, setQuery] = useState("")
  const [status, setStatus] = useState<string[]>(() => (licences.some((l) => l.status === "pending") ? ["pending"] : []))
  const [region, setRegion] = useState<string[]>([])
  const [acting, setActing] = useState<{ licence: AdminLicence; decision: Decision } | null>(null)
  const [peek, setPeek] = useState<AdminLicence | null>(null)
  // The list is read again once the sheet closes, so its answer stays on screen until then.
  const [dirty, setDirty] = useState(false)
  const regions = useMemo(() => [...new Set(licences.map((l) => l.region).filter(Boolean))].sort(), [licences])
  const shown = useMemo(
    () => licences.filter((l) => matches(query, l.firm, l.licenceType, l.regulator, l.number, l.jurisdiction) && (!status.length || status.includes(l.status)) && (!region.length || region.includes(l.region))),
    [licences, query, status, region],
  )
  const { page, pages, shown: onPage, setPage } = usePaged(shown)
  const exportCsv = () =>
    downloadCsv(
      "licences.csv",
      csvOf(["Firm", "Licence", "Regulator", "Region", "Jurisdiction", "Number", "Valid from", "Valid to", "Review", "Note"], shown.map((l) => [l.firm ?? "", l.licenceType, l.regulator, l.region, l.jurisdiction ?? "", l.number ?? "", dateOf(l.validFrom), dateOf(l.validTo), l.status, l.reviewNote ?? ""])),
    )
  return (
    <div className="flex flex-1 flex-col gap-4 lg:gap-5" data-admin-licences>
      <Panel id="admin-licence-figures">
        <KpiRow kpis={licenceKpis(licences)} />
      </Panel>
      <AdminList
        id="licences"
        search={query}
        onSearch={(q) => (setQuery(q), setPage(1))}
        searchLabel="Search licences by firm, type, regulator, number or jurisdiction"
        facets={[
          { id: "status", label: "Review", options: STATUSES.map((s) => ({ value: s, label: reviewWords(s) })), selected: status, onChange: (v) => (setStatus(v), setPage(1)) },
          { id: "region", label: "Region", options: regions.map((r) => ({ value: r, label: r })), selected: region, onChange: (v) => (setRegion(v), setPage(1)) },
        ]}
        onClearFilters={() => (setStatus([]), setRegion([]))}
        onExport={exportCsv}
        exportDisabled={!shown.length}
        page={page}
        pages={pages}
        total={shown.length}
        onPage={setPage}
      >
        <AdminTable
          head={LICENCES_HEAD}
          cols={LICENCES_COLS}
          rowKeys={onPage.map((l) => l.id)}
          onRow={(i) => setPeek(onPage[i])}
          rows={onPage.map((l) => [
            <LicenceFirm key="f" licence={l} />,
            l.licenceType,
            l.regulator,
            regionWords(l),
            l.number ?? "—",
            dateOf(l.validTo),
            <LicenceStatus key="s" status={l.status} />,
            <LicenceActions key="a" licence={l} onAct={(decision) => setActing({ licence: l, decision })} onView={() => setPeek(l)} />,
          ])}
          empty={licences.length ? "No licences match these filters." : "No licences registered yet."}
        />
      </AdminList>
      <LicencePeek licence={peek} onClose={() => setPeek(null)} onAct={(licence, decision) => setActing({ licence, decision })} />
      <ReviewLicenceSheet
        licence={acting?.licence ?? null}
        decision={acting?.decision ?? null}
        onClose={() => {
          setActing(null)
          if (dirty) onChanged()
        }}
        onDone={() => setDirty(true)}
      />
    </div>
  )
}

export function LicencesTab() {
  const pick = useCallback((b: Record<string, unknown>) => (Array.isArray(b.licences) ? (b.licences as AdminLicence[]) : undefined), [])
  const { state, reload } = useAdminData("/api/admin/licences", pick)
  return state.kind === "ready" ? <LicencesAdminView licences={state.data} onChanged={reload} /> : <AdminNotReady state={state} what="Licences" />
}
