"use client"

// The two actions of an app's information tabs, each a labelled button opening a sheet (tabs only show):
// - Propose agreement (Agreements tab): the one Propose agreement drawer (components/propose-agreement-sheet.tsx), for
//   an agreement between the app's workspace and a firm sponsoring its products. Mynt tells the other firm, which
//   accepts or declines; then both sign.
// - Choose personas (Customers tab): which of its products' customer segments the app targets.
// Mynt checks everything again and may refuse; its reason is shown in its own words. The views are
// server-renderable for the tests.
import { useEffect, useMemo, useState } from "react"
import { FilePlus2 } from "lucide-react"

import { Drawer, send } from "@/components/form-drawer"
import { ProposeAgreementDrawer } from "@/components/propose-agreement-sheet"
import { Button } from "@/components/ui/button"
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { AGREEMENT_ACTION_LABELS, sponsorsFromCoverage, type AgreementAction, type AgreementScope, type AppAgreements, type AppCustomers } from "@/lib/app-panel"
import type { ProposeTarget } from "@/lib/lp-agreements"
import { coverageText, type AgreementCoverage } from "@/lib/promotions"

const field = "rounded-md border border-input bg-background px-2 py-1.5 text-sm"

type Result = { ok: true; message: string } | { ok: false; message: string }
async function post(url: string, body: unknown, fetcher: typeof fetch): Promise<Result> {
  const res = await fetcher(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => null)
  const data = (await res?.json().catch(() => null)) as { message?: string } | null
  if (res?.status === 401 && typeof window !== "undefined") window.dispatchEvent(new Event("mynt:signed-out"))
  if (!res?.ok) return { ok: false, message: data?.message ?? "Couldn't reach Mynt. Please try again." }
  return { ok: true, message: data?.message ?? "Done." }
}

export type Proposal = {
  counterparty_entity_id: string
  kind: "program" | "vendor" | "data_sharing"
  scopes: AgreementScope[] // what it covers: one or more of AGREEMENT_SCOPES
  products: string[]
  terms_summary: string
  document_url?: string
  effective_from?: string
  effective_to?: string
}

// A shortcut's pre-fill: the sponsor and the products a missing program agreement is for.
export type ProposalStart = { counterparty: string; products: string[] }

const APP_KINDS = ["program", "vendor", "data_sharing"] as const

/** Propose agreement on an app's own tabs: the Licences page's drawer (components/propose-agreement-sheet.tsx), the app
 * fixed, the other party one of the firms sponsoring its products; a program agreement covers only what that firm
 * sponsors, the other kinds any of the app's products. */
export function ProposeAgreementSheet({
  appId,
  data,
  initial,
  open,
  onClose,
  onDone,
  fetcher,
}: {
  appId: string
  data: Pick<AppAgreements, "sponsors" | "products">
  initial?: ProposalStart
  open: boolean
  onClose: () => void
  onDone: () => void
  fetcher?: typeof fetch
}) {
  if (!open) return null
  if (!data.sponsors.length)
    return (
      <Drawer id="propose-agreement" title="Propose agreement" onRequestClose={onClose}>
        <p className="text-sm text-muted-foreground" data-no-sponsors>
          None of this app&apos;s products has a licence provider sponsoring it yet, so there&apos;s no one to propose a program agreement to. Agreements are made with the firms behind the app&apos;s products.
        </p>
      </Drawer>
    )
  const name = (id: string) => data.products.find((p) => p.id === id)?.name ?? id
  const targets: ProposeTarget[] = data.sponsors.map((s) => ({ side: "app", id: s.entityId, name: s.name, apps: [{ id: appId, name: "This app", productIds: s.productIds }] }))
  return (
    <ProposeAgreementDrawer
      description="An agreement between this app's workspace and a firm behind its products. They accept or decline it; then both sides sign. Recorded in the audit trail."
      targets={targets}
      kinds={APP_KINDS}
      initial={initial ? { target: initial.counterparty, products: initial.products } : undefined}
      fixedApp
      productName={name}
      productKinds={APP_KINDS}
      productsFor={(t, _app, kind) => (kind === "program" ? (data.sponsors.find((s) => s.entityId === t.id)?.productIds ?? []) : data.products.map((p) => p.id))}
      targetLabel={(t) => `${t.name} (sponsors ${(data.sponsors.find((s) => s.entityId === t.id)?.productIds ?? []).map(name).join(", ")})`}
      send={(b) => {
        const body: Proposal = {
          counterparty_entity_id: b.target_id,
          kind: b.kind as Proposal["kind"],
          scopes: b.scopes,
          products: b.products,
          terms_summary: b.terms_summary,
          ...(b.document_url ? { document_url: b.document_url } : {}),
          ...(b.effective_from ? { effective_from: b.effective_from } : {}),
          ...(b.effective_to ? { effective_to: b.effective_to } : {}),
        }
        return send(`/api/apps/${encodeURIComponent(appId)}/agreements`, body, { fetcher })
      }}
      onAdded={onDone}
      onClose={onClose}
    />
  )
}

// ---- an agreement's row actions, on either side: Sign, End agreement, Withdraw, Accept, Decline ----
//
// Each opens a sheet saying what it does; ending and withdrawing take the reason (the other side sees it),
// accepting and declining an optional note. The sheet posts { action, reason | note } to the side's own route:
// /api/apps/<app>/agreements/<id> for the app's side, /api/agreements/<id> for the other firm's.

export type AgreementSummary = { id: string; title: string; lines: string[] }
// What the routes take: Withdraw and End agreement are both Mynt's terminate_app_agreement.
export type AgreementActionBody = { action: "sign" | "terminate" | "accept" | "decline"; reason?: string; note?: string }

const ACTION_COPY: Record<AgreementAction, { title: string; says: string; button: string; busy: string; reason: "required" | "optional" | null }> = {
  sign: { title: "Sign agreement", says: "Records your side's signature, with your name and the time, in the audit trail. It's signed once both sides have signed.", button: "Sign agreement", busy: "Signing…", reason: null },
  end: { title: "End agreement", says: "Ends it for both sides. The other side is told, with your reason. An app in production that relied on it keeps running, but its production checks fail until a new program agreement is signed.", button: "End agreement", busy: "Ending…", reason: "required" },
  withdraw: { title: "Withdraw proposal", says: "Withdraws your proposal before the other side answers it. They're told, with your reason.", button: "Withdraw proposal", busy: "Withdrawing…", reason: "required" },
  accept: { title: "Accept agreement", says: "Accepts the other side's proposal for your side. Then both sides sign it; it's in force only once both have.", button: "Accept agreement", busy: "Accepting…", reason: "optional" },
  decline: { title: "Decline agreement", says: "Declines the other side's proposal for your side. Either side can propose another.", button: "Decline agreement", busy: "Declining…", reason: "optional" },
}
export const actionTitle = (a: AgreementAction) => ACTION_COPY[a].title

export function AgreementActionView({
  action,
  agreement,
  busy = false,
  error = null,
  result = null,
  onSubmit,
}: {
  action: AgreementAction
  agreement: AgreementSummary
  busy?: boolean
  error?: string | null
  result?: string | null
  onSubmit: (body: AgreementActionBody) => void
}) {
  const copy = ACTION_COPY[action]
  const [text, setText] = useState("")
  const needs = copy.reason === "required"
  return (
    <form
      className="flex flex-col gap-3"
      data-agreement-action-form={action}
      onSubmit={(e) => {
        e.preventDefault()
        const t = text.trim()
        if (action === "sign") onSubmit({ action: "sign" })
        else if (action === "end" || action === "withdraw") onSubmit({ action: "terminate", reason: t })
        else onSubmit({ action, ...(t ? { note: t } : {}) })
      }}
    >
      <div className="rounded-lg border p-3 text-sm" data-agreement-summary={agreement.id}>
        <p className="font-medium">{agreement.title}</p>
        {agreement.lines.map((l) => (
          <p key={l} className="text-muted-foreground">
            {l}
          </p>
        ))}
      </div>
      <p className="text-sm text-muted-foreground">{copy.says}</p>
      {copy.reason && (
        <label className="flex flex-col gap-1 text-sm">
          {needs ? "Reason" : "Note to the other side (optional)"}
          <textarea className={`${field} min-h-20`} value={text} onChange={(e) => setText(e.target.value)} maxLength={2000} required={needs} data-agreement-reason />
        </label>
      )}
      {result === null && (
        <div>
          <Button type="submit" variant={action === "end" || action === "decline" || action === "withdraw" ? "destructive" : "default"} disabled={busy || (needs && text.trim().length < 3)} data-agreement-action-submit={action}>
            {busy ? copy.busy : copy.button}
          </Button>
        </div>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive" data-agreement-action-error>
          {error}
        </p>
      )}
      {result && (
        <p role="status" className="text-sm font-medium" data-agreement-action-result>
          {result}
        </p>
      )}
    </form>
  )
}

export function AgreementActionSheet({
  url,
  action,
  agreement,
  onClose,
  onDone,
  fetcher = (...a) => fetch(...a),
}: {
  url: string // the side's route for this agreement
  action: AgreementAction | null // null: closed
  agreement: AgreementSummary | null
  onClose: () => void
  onDone: () => void
  fetcher?: typeof fetch
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<string | null>(null)
  const [round, setRound] = useState(0)
  const open = action !== null && agreement !== null
  useEffect(() => {
    if (!open) return
    setError(null)
    setResult(null)
    setRound((r) => r + 1)
  }, [open, action, agreement?.id])
  const submit = async (body: AgreementActionBody) => {
    if (busy) return
    setBusy(true)
    setError(null)
    const r = await post(url, body, fetcher)
    setBusy(false)
    if (!r.ok) return setError(r.message)
    setResult(r.message)
    onDone()
  }
  return (
    <Sheet open={open} onOpenChange={(o) => !o && onClose()}>
      <SheetContent side="right" className="w-full overflow-y-auto sm:max-w-lg" data-agreement-action-sheet={action ?? undefined}>
        <SheetHeader>
          <SheetTitle>{action ? ACTION_COPY[action].title : "Agreement"}</SheetTitle>
          <SheetDescription>Recorded in the audit trail; the other side is told.</SheetDescription>
        </SheetHeader>
        <div className="px-4 pb-6">
          {open && <AgreementActionView key={round} action={action} agreement={agreement} busy={busy} error={error} result={result} onSubmit={(b) => void submit(b)} />}
        </div>
      </SheetContent>
    </Sheet>
  )
}

/** A row's labelled action buttons. */
export function AgreementActionButtons({ actions, onAction, id }: { actions: AgreementAction[]; onAction: (a: AgreementAction) => void; id: string }) {
  if (!actions.length) return null
  return (
    <div className="flex flex-wrap gap-1.5" data-agreement-actions={id}>
      {actions.map((a) => (
        <Button key={a} size="sm" variant="outline" className="h-7" onClick={() => onAction(a)} data-agreement-action={a}>
          {AGREEMENT_ACTION_LABELS[a]}
        </Button>
      ))}
    </div>
  )
}

// ---- production's program agreements: each product's sponsor, and whether a signed agreement covers it ----

/**
 * The program agreements production needs, one row per product and sponsor, each "Signed and in force" or why
 * not. A missing one has a "Propose agreement" shortcut (owners and admins), pre-filled with that sponsor and
 * product. Used by the Products and Agreements tabs and the Move to production sheet.
 */
export function ProgramCoverage({
  appId,
  coverage,
  canPropose,
  onChanged,
  sheetData,
}: {
  appId: string
  coverage: AgreementCoverage[]
  canPropose: boolean
  onChanged?: () => void
  sheetData?: Pick<AppAgreements, "sponsors" | "products"> // what the sheet offers; by default, the sponsors in `coverage`
}) {
  const [start, setStart] = useState<ProposalStart | null>(null)
  const data = useMemo(() => sheetData ?? sponsorsFromCoverage(coverage), [sheetData, coverage])
  if (!coverage.length)
    return (
      <p className="text-sm text-muted-foreground" data-program-coverage="none">
        No licence provider sponsors this app&apos;s products where it serves, so production needs no program agreement.
      </p>
    )
  return (
    <>
      <ul className="flex flex-col divide-y rounded-lg border text-sm" data-program-coverage>
        {coverage.map((c) => (
          <li key={`${c.productId}/${c.sponsorId}`} className="flex flex-wrap items-center justify-between gap-2 p-2.5" data-coverage={`${c.productId}/${c.sponsorId}`} data-covered={c.covered}>
            <div className="flex min-w-0 flex-col">
              <span className="font-medium">
                {c.sponsorName} for {c.productName}
              </span>
              <span className={c.covered ? "text-xs text-muted-foreground" : "text-xs text-destructive"}>{coverageText(c)}</span>
            </div>
            {!c.covered && canPropose && (
              <Button size="sm" variant="outline" className="h-7" onClick={() => setStart({ counterparty: c.sponsorId, products: [c.productId] })} data-propose-for={`${c.productId}/${c.sponsorId}`}>
                <FilePlus2 /> Propose agreement
              </Button>
            )}
          </li>
        ))}
      </ul>
      {canPropose && <ProposeAgreementSheet appId={appId} data={data} initial={start ?? undefined} open={start !== null} onClose={() => setStart(null)} onDone={() => onChanged?.()} />}
    </>
  )
}

export type PersonaChoice = { product_id: string; segment_id: string }

export function ChoosePersonasView({
  data,
  busy = false,
  error = null,
  result = null,
  onSubmit,
}: {
  data: Pick<AppCustomers, "products">
  busy?: boolean
  error?: string | null
  result?: string | null
  onSubmit: (segments: PersonaChoice[]) => void
}) {
  const key = (c: PersonaChoice) => `${c.product_id}/${c.segment_id}`
  const [chosen, setChosen] = useState<Set<string>>(() => new Set(data.products.flatMap((p) => p.personas.filter((s) => s.targeted).map((s) => key({ product_id: p.id, segment_id: s.id })))))
  const any = data.products.some((p) => p.personas.length)
  if (!any)
    return (
      <p className="text-sm text-muted-foreground" data-no-personas>
        None of this app&apos;s products declares customer segments yet, so there are no personas to choose from.
      </p>
    )
  return (
    <form
      className="flex flex-col gap-4"
      data-choose-personas-form
      onSubmit={(e) => {
        e.preventDefault()
        onSubmit([...chosen].map((k) => ({ product_id: k.slice(0, k.indexOf("/")), segment_id: k.slice(k.indexOf("/") + 1) })))
      }}
    >
      {data.products
        .filter((p) => p.personas.length)
        .map((p) => (
          <fieldset key={p.id} className="flex flex-col gap-1 text-sm" data-personas-product={p.id}>
            <legend className="mb-1 font-medium">{p.name}</legend>
            {p.personas.map((s) => {
              const k = key({ product_id: p.id, segment_id: s.id })
              return (
                <label key={s.id} className="flex items-center gap-2">
                  <input
                    type="checkbox"
                    checked={chosen.has(k)}
                    onChange={(e) =>
                      setChosen((cur) => {
                        const next = new Set(cur)
                        if (e.target.checked) next.add(k)
                        else next.delete(k)
                        return next
                      })
                    }
                    data-persona={k}
                  />
                  {s.name}
                  {s.kind ? <span className="text-xs text-muted-foreground">({s.kind})</span> : null}
                </label>
              )
            })}
          </fieldset>
        ))}
      {result === null && (
        <div>
          <Button type="submit" disabled={busy} data-choose-personas-submit>
            {busy ? "Saving…" : "Save personas"}
          </Button>
        </div>
      )}
      {error && (
        <p role="alert" className="text-sm text-destructive" data-personas-error>
          {error}
        </p>
      )}
      {result && (
        <p role="status" className="text-sm font-medium" data-personas-result>
          {result}
        </p>
      )}
    </form>
  )
}

export function ChoosePersonasSheet({
  appId,
  data,
  open,
  onClose,
  onDone,
  fetcher = (...a) => fetch(...a),
}: {
  appId: string
  data: Pick<AppCustomers, "products">
  open: boolean
  onClose: () => void
  onDone: () => void
  fetcher?: typeof fetch
}) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<string | null>(null)
  const [round, setRound] = useState(0)
  useEffect(() => {
    if (!open) return
    setError(null)
    setResult(null)
    setRound((r) => r + 1)
  }, [open])
  const submit = async (segments: PersonaChoice[]) => {
    if (busy) return
    setBusy(true)
    setError(null)
    const r = await post(`/api/apps/${encodeURIComponent(appId)}/customers`, { segments }, fetcher)
    setBusy(false)
    if (!r.ok) return setError(r.message)
    setResult(r.message)
    onDone()
  }
  return (
    <Sheet open={open} onOpenChange={(o) => !o && onClose()}>
      <SheetContent side="right" className="w-full overflow-y-auto sm:max-w-lg" data-choose-personas-sheet>
        <SheetHeader>
          <SheetTitle>Choose personas</SheetTitle>
          <SheetDescription>The customers this app is for, from the segments its products declare. Recorded in the audit trail.</SheetDescription>
        </SheetHeader>
        <div className="px-4 pb-6">
          <ChoosePersonasView key={round} data={data} busy={busy} error={error} result={result} onSubmit={(s) => void submit(s)} />
        </div>
      </SheetContent>
    </Sheet>
  )
}
