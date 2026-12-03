"use client"

// Workflow runs in the builder chat (lib/workflows.ts): the confirmation sheet a workflow command opens before
// anything starts (what it will do, who judges it, its caps, what it will never do), the live step timeline card of
// the app's run (each step with its status and links, spend against the cap, rounds, Stop run), what a person does
// next when the run waits for them, and the sheet where an owner or admin accepts the risks /risk-assess drafted.
// Tabs show; these sheets and labelled buttons change things.
import { useCallback, useEffect, useState } from "react"
import { CircleStop, Play } from "lucide-react"

import { ApprovalSummary } from "@/components/approval"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { PANEL_TAB_EVENT } from "@/lib/app-panel"
import { OPEN_PROMOTION_EVENT } from "@/components/promotion-view"
import { PUT_ONLINE_EVENT } from "@/components/hosting-control"
import {
  NEVER_WORDS,
  OPEN_STATUSES,
  roundsFor,
  shortId,
  STATUS_LABELS,
  usd,
  workflowInfo,
  WORKFLOW_RUN_EVENT,
  type NextAction,
  type RiskDraft,
  type WorkflowRun,
  type WorkflowsState,
} from "@/lib/workflows"

const base = (appId: string) => `/api/apps/${encodeURIComponent(appId)}/workflows`
const post = async (appId: string, body: unknown) => {
  const res = await fetch(base(appId), { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) })
  const data = (await res.json().catch(() => null)) as { message?: string; run?: WorkflowRun } | null
  return { ok: res.ok, message: data?.message ?? (res.ok ? null : "Mynt couldn't do that. Please try again."), run: data?.run ?? null }
}

/** The app's runs and limits, read now and every few seconds while a run is open. */
export function useWorkflowRuns(appId: string, interval = 5000) {
  const [state, setState] = useState<WorkflowsState | null>(null)
  const [error, setError] = useState<string | null>(null)
  const load = useCallback(async () => {
    try {
      const res = await fetch(base(appId))
      const data = (await res.json().catch(() => null)) as (WorkflowsState & { message?: string }) | null
      if (!res.ok) return setError(data?.message ?? "Couldn't read this app's workflow runs.")
      setError(null)
      setState(data)
    } catch {
      setError("Couldn't reach the studio. Check your connection.")
    }
  }, [appId])
  useEffect(() => {
    void load()
    const again = () => void load()
    window.addEventListener(WORKFLOW_RUN_EVENT, again)
    return () => window.removeEventListener(WORKFLOW_RUN_EVENT, again)
  }, [load])
  const open = state?.runs.some((r) => OPEN_STATUSES.includes(r.status)) ?? false
  useEffect(() => {
    if (!open) return
    const t = window.setInterval(() => void load(), interval)
    return () => window.clearInterval(t)
  }, [open, load, interval])
  return { state, error, reload: load }
}

// ---- the confirmation sheet ----

export function WorkflowStartSheet({
  appId,
  kind,
  arg = "",
  onClose,
  state,
}: {
  appId: string
  kind: string | null
  arg?: string
  onClose: () => void
  state: WorkflowsState | null
}) {
  const info = kind ? workflowInfo(kind) : null
  const [area, setArea] = useState(arg)
  const [fix, setFix] = useState(arg.trim().toLowerCase() === "fix")
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<string | null>(null)
  useEffect(() => {
    setArea(kind === "test-loop" ? arg : "")
    setFix(arg.trim().toLowerCase() === "fix")
    setError(null)
    setResult(null)
  }, [kind, arg])
  const limits = state?.limits ?? null
  const args = kind === "test-loop" ? { area: area.trim() } : kind === "disclosure-check" ? { fix } : {}
  const rounds = limits ? roundsFor(kind ?? "", args, limits.maxRounds) : null
  const why = !info
    ? null
    : state && !state.available
      ? "Workflow runs can't run on this Mynt yet."
      : info.managers && state && !state.canStartManaged
        ? "Only the workspace's owners and admins start this one. Ask one of them."
        : kind === "test-loop" && area.trim().length < 2
          ? "Name the area to write tests for."
          : null
  const start = async () => {
    if (!kind || why) return
    setBusy(true)
    setError(null)
    try {
      const r = await post(appId, { action: "start", kind, ...(Object.keys(args).length ? { args } : {}) })
      if (!r.ok) return setError(r.message)
      setResult(r.message)
      window.dispatchEvent(new CustomEvent(WORKFLOW_RUN_EVENT, { detail: { appId } }))
    } catch {
      setError("Couldn't reach the studio. Check your connection.")
    } finally {
      setBusy(false)
    }
  }
  return (
    <Sheet open={!!info} onOpenChange={(o) => !o && onClose()}>
      <SheetContent side="right" className="w-full overflow-y-auto sm:max-w-lg" data-workflow-sheet={kind ?? ""}>
        {info && (
          <>
            <SheetHeader>
              <SheetTitle>
                <span className="font-mono">/{info.kind}</span> {info.title}
              </SheetTitle>
              <SheetDescription>Nothing starts until you press Start. Mynt&apos;s coding agent does the work; Mynt decides when it&apos;s done.</SheetDescription>
            </SheetHeader>
            <div className="flex flex-col gap-4 px-4 pb-4">
              <ApprovalSummary
                rows={[
                  ["What it will do", info.description, "what"],
                  ["Who decides it's done", info.judge, "judge"],
                  ["Its cap", limits ? `Up to ${usd(limits.capUsd)}, counting its builds and reviews as Mynt measures them` : "Not measured yet: Mynt says when the sheet has read it", "cap"],
                  ["Its rounds", rounds === null ? "Not measured yet" : rounds === 0 ? "No fix round: a report only" : `Up to ${rounds} fix round(s); it stops early when a round makes no progress`, "rounds"],
                  state?.usage ? ["This workspace this month", `${usd(state.usage.usd)} of ${usd(state.usage.limitUsd)} (${state.usage.month}; a run that hasn't ended counts at its cap)`, "month"] : null,
                  [
                    "What it will never do",
                    <ul key="never" className="list-disc pl-4" data-workflow-never>
                      {NEVER_WORDS.map((w) => (
                        <li key={w}>{w[0].toUpperCase() + w.slice(1)}</li>
                      ))}
                    </ul>,
                    "never",
                  ],
                  ["Then", "It shows in the chat as a timeline of its steps. When a step is yours (Put online, Move to staging, a sign-off), it stops and shows the button.", "then"],
                ]}
              />
              {result === null && (
                <form
                  className="flex flex-col gap-3"
                  onSubmit={(e) => {
                    e.preventDefault()
                    void start()
                  }}
                  data-workflow-form
                >
                  {kind === "test-loop" && (
                    <label className="flex flex-col gap-1 text-sm">
                      Area to test
                      <input className="rounded-md border border-input bg-background px-2 py-1.5 text-sm" value={area} onChange={(e) => setArea(e.target.value)} placeholder="sign-up, the offer page, webhooks…" maxLength={200} data-workflow-area />
                    </label>
                  )}
                  {kind === "disclosure-check" && (
                    <label className="flex items-center gap-2 text-sm">
                      <input type="checkbox" checked={fix} onChange={(e) => setFix(e.target.checked)} data-workflow-fix />
                      Also run one fix round when a disclosure is missing
                    </label>
                  )}
                  {why && (
                    <p className="text-sm text-muted-foreground" data-workflow-why>
                      {why}
                    </p>
                  )}
                  <div className="flex gap-2">
                    <Button type="submit" disabled={busy || !!why} data-workflow-start>
                      <Play />
                      {busy ? "Starting…" : `Start /${info.kind}`}
                    </Button>
                    <Button type="button" variant="outline" onClick={onClose}>
                      Cancel
                    </Button>
                  </div>
                </form>
              )}
              {error && (
                <p role="alert" className="text-sm text-destructive" data-workflow-error>
                  {error}
                </p>
              )}
              {result && (
                <p role="status" className="text-sm font-medium" data-workflow-result>
                  {result}
                </p>
              )}
            </div>
          </>
        )}
      </SheetContent>
    </Sheet>
  )
}

// ---- the live timeline card ----

const STATUS_TONE: Record<string, "default" | "secondary" | "destructive" | "outline"> = {
  queued: "outline",
  running: "secondary",
  waiting_for_person: "default",
  succeeded: "secondary",
  stopped: "outline",
  failed: "destructive",
  capped: "outline",
}
const STEP_WORDS: Record<string, string> = { running: "Running", passed: "Passed", failed: "Didn't pass", done: "Done", stopped: "Stopped" }

/** What a person's next action opens: the top bar's sheets, or the tab where it is. The run never does it. */
export function openNextAction(appId: string, next: NextAction, onRisks?: () => void) {
  if (next.action === "deploy_app") return window.dispatchEvent(new CustomEvent(PUT_ONLINE_EVENT, { detail: { projectId: appId } }))
  if (next.action === "promote_app" || next.action === "request_promotion_signoff") return window.dispatchEvent(new CustomEvent(OPEN_PROMOTION_EVENT, { detail: { appId } }))
  if (next.action === "add_risk" && onRisks) return onRisks()
  window.dispatchEvent(new CustomEvent(PANEL_TAB_EVENT, { detail: { projectId: appId, tab: next.tab ?? (next.action === "request_production_review" ? "security" : "activity") } }))
}

export function WorkflowRunCard({ run, appId, onStop, stopping = false, onDismiss, onRisks }: { run: WorkflowRun; appId: string; onStop?: () => void; stopping?: boolean; onDismiss?: () => void; onRisks?: () => void }) {
  const open = OPEN_STATUSES.includes(run.status)
  return (
    <section className="flex flex-col gap-2 rounded-xl border bg-card p-3 text-left text-sm text-foreground" data-workflow-card={run.id} data-workflow-status={run.status}>
      <header className="flex flex-wrap items-center gap-2">
        <span className="font-mono text-xs">/{run.kind}</span>
        <span className="font-medium">{run.title}</span>
        <Badge variant={STATUS_TONE[run.status] ?? "outline"} data-workflow-badge>
          {STATUS_LABELS[run.status]}
        </Badge>
        <span className="ml-auto text-xs text-muted-foreground tabular-nums" data-workflow-spend>
          {usd(run.spentUsd)} of {usd(run.capUsd)} · round {run.rounds} of {run.maxRounds}
        </span>
      </header>
      {run.judge && <p className="text-xs text-muted-foreground">Mynt judges: {run.judge}</p>}
      <ol className="flex max-h-56 flex-col gap-1 overflow-y-auto" data-workflow-steps>
        {run.steps.map((s) => (
          <li key={s.seq} className="flex flex-col rounded-md border px-2 py-1" data-workflow-step={s.kind} data-step-status={s.status}>
            <div className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate font-medium" title={s.title}>
                {s.title}
              </span>
              {s.buildId && (
                <a className="font-mono text-xs underline" href={`/${encodeURIComponent(appId)}/${encodeURIComponent(s.buildId)}`} data-step-build>
                  Build {shortId(s.buildId)}
                </a>
              )}
              {s.reviewId && (
                <button type="button" className="font-mono text-xs underline" onClick={() => window.dispatchEvent(new CustomEvent(PANEL_TAB_EVENT, { detail: { projectId: appId, tab: "security" } }))} data-step-review>
                  Review {shortId(s.reviewId)}
                </button>
              )}
              {(s.kind === "build" || s.kind === "review") && <span className="text-xs text-muted-foreground tabular-nums">{usd(s.costUsd)}</span>}
              <span className="text-xs text-muted-foreground">{STEP_WORDS[s.status] ?? s.status}</span>
            </div>
            {s.output && <p className="line-clamp-2 text-xs text-muted-foreground" title={s.output}>{s.output}</p>}
          </li>
        ))}
        {!run.steps.length && <li className="text-xs text-muted-foreground">{run.currentStep ?? "Queued: it starts within a few seconds."}</li>}
      </ol>
      {run.reason && !open && <p className="text-xs" data-workflow-reason>{run.reason}</p>}
      {run.status === "waiting_for_person" && run.reason && <p className="text-xs" data-workflow-reason>{run.reason}</p>}
      {run.person.length > 0 && (
        <ul className="list-disc pl-4 text-xs text-muted-foreground" data-workflow-person>
          {run.person.map((p) => (
            <li key={p.label}>{p.label}{p.detail ? `: ${p.detail}` : ""}</li>
          ))}
        </ul>
      )}
      <footer className="flex flex-wrap items-center gap-2">
        {run.next && (
          <Button size="sm" onClick={() => openNextAction(appId, run.next!, onRisks)} data-workflow-next={run.next.action} title={run.next.why}>
            {run.next.label}
          </Button>
        )}
        {run.next && <span className="text-xs text-muted-foreground">{run.next.who === "mynt_admin" ? "A Mynt admin does this" : run.next.who === "owner_or_admin" ? "An owner or admin of the workspace does this" : ""}</span>}
        {open && onStop && (
          <Button size="sm" variant="outline" className="ml-auto" onClick={onStop} disabled={stopping} data-workflow-stop>
            <CircleStop />
            {stopping ? "Stopping…" : "Stop run"}
          </Button>
        )}
        {!open && onDismiss && (
          <Button size="sm" variant="ghost" className="ml-auto" onClick={onDismiss} data-workflow-dismiss>
            Hide
          </Button>
        )}
      </footer>
    </section>
  )
}

// ---- the risks /risk-assess drafted, for an owner or admin to accept ----

export function RiskDraftsSheet({ appId, drafts, open, onClose }: { appId: string; drafts: RiskDraft[]; open: boolean; onClose: () => void }) {
  const [done, setDone] = useState<Record<string, string>>({})
  const [busy, setBusy] = useState<string | null>(null)
  const accept = async (d: RiskDraft) => {
    setBusy(d.title)
    try {
      const res = await fetch(`/api/apps/${encodeURIComponent(appId)}/risks`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ action: "add", title: d.title, category: d.category, likelihood: d.likelihood, impact: d.impact, ...(d.description ? { description: d.description } : {}), ...(d.mitigation ? { mitigation: d.mitigation } : {}) }),
      })
      const data = (await res.json().catch(() => null)) as { message?: string } | null
      setDone((x) => ({ ...x, [d.title]: data?.message ?? (res.ok ? "Added." : "Mynt didn't add it.") }))
    } catch {
      setDone((x) => ({ ...x, [d.title]: "Couldn't reach the studio." }))
    } finally {
      setBusy(null)
    }
  }
  return (
    <Sheet open={open} onOpenChange={(o) => !o && onClose()}>
      <SheetContent side="right" className="w-full overflow-y-auto sm:max-w-lg" data-risk-drafts-sheet>
        <SheetHeader>
          <SheetTitle>Drafted risks</SheetTitle>
          <SheetDescription>The coding agent drafted these. None is on the register until an owner or admin adds it.</SheetDescription>
        </SheetHeader>
        <ul className="flex flex-col gap-3 px-4 pb-4">
          {drafts.map((d) => (
            <li key={d.title} className="rounded-lg border p-3 text-sm" data-risk-draft>
              <p className="font-medium">{d.title}</p>
              <p className="text-xs text-muted-foreground">
                {d.category} · likelihood {d.likelihood} · impact {d.impact}
              </p>
              {d.description && <p className="mt-1">{d.description}</p>}
              {d.mitigation && <p className="mt-1 text-muted-foreground">Mitigation: {d.mitigation}</p>}
              <div className="mt-2">
                {done[d.title] ? (
                  <p role="status" className="text-xs">{done[d.title]}</p>
                ) : (
                  <Button size="sm" variant="outline" onClick={() => void accept(d)} disabled={busy !== null} data-risk-accept>
                    {busy === d.title ? "Adding…" : "Add to register"}
                  </Button>
                )}
              </div>
            </li>
          ))}
        </ul>
      </SheetContent>
    </Sheet>
  )
}

/** The builder chat's run card: the app's open run (or the one that just ended, until hidden), live. */
export function WorkflowRunPanel({ appId, state, reload }: { appId: string; state: WorkflowsState | null; reload: () => void }) {
  const [hidden, setHidden] = useState<Set<string>>(() => new Set())
  const [stopping, setStopping] = useState(false)
  const [risks, setRisks] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const run = state?.runs.find((r) => !hidden.has(r.id) && (OPEN_STATUSES.includes(r.status) || (r.finishedAt && Date.now() - Date.parse(r.finishedAt) < 24 * 3600_000)))
  if (!run) return null
  const stop = async () => {
    setStopping(true)
    const r = await post(appId, { action: "stop", id: run.id }).catch(() => ({ ok: false, message: "Couldn't reach the studio." }))
    setMessage(r.message)
    setStopping(false)
    void reload()
  }
  return (
    <div className="flex flex-col gap-1" data-workflow-panel>
      <WorkflowRunCard run={run} appId={appId} onStop={() => void stop()} stopping={stopping} onDismiss={() => setHidden((h) => new Set(h).add(run.id))} onRisks={() => setRisks(true)} />
      {message && <p className="text-xs text-muted-foreground">{message}</p>}
      <RiskDraftsSheet appId={appId} drafts={run.riskDrafts} open={risks} onClose={() => setRisks(false)} />
    </div>
  )
}
