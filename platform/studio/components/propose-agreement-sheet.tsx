"use client"

// Propose agreement: ONE drawer (components/form-drawer.tsx) for every place an agreement is proposed.
// - The Licences page's Business agreements, MSA and SLA tabs (ProposeSheet), from either side: a developer
//   managing the workspace proposes to a firm sponsoring its apps' products; a licence provider proposes to a
//   workspace whose apps use products its firm sponsors. Its title is the tab's button: Propose agreement, Propose
//   MSA, Propose SLA.
// - An app's Agreements tab and its production shortcut (components/app-agreement-sheets.tsx ProposeAgreementSheet):
//   the app is fixed, the other party one of the firms sponsoring its products.
// The drawer asks for the other party, the app (every agreement is for one app, MSAs and SLAs too), the kind (the
// tab's kinds), its scope (one or more of AGREEMENT_SCOPES), the products a program agreement covers, a summary of the
// terms, the document (a link, or for a licence provider one of its firm's templates as the starting document) and the
// dates. The other side accepts or declines; it's in force once both have signed. Mynt checks everything again.
import { useEffect, useRef } from "react"
import { useFormContext } from "react-hook-form"
import { z } from "zod"

import { CheckboxGroupField, FormDrawer, RadioField, SelectField, send, TextareaField, TextField, type Option, type Outcome } from "@/components/form-drawer"
import type { TemplateRow } from "@/lib/agreement-esign"
import { AGREEMENT_KIND_LABELS, AGREEMENT_SCOPES, type AgreementScope } from "@/lib/app-panel"
import type { AgreementSide, ProposeTarget } from "@/lib/lp-agreements"

const SIDE_WORD: Record<AgreementSide, string> = { app: "Your workspace (the app's side)", counterparty: "Your firm (the licence provider)" }

export type ProposalBody = {
  side: AgreementSide
  target_id: string
  app_id?: string
  kind: string
  scopes: AgreementScope[] // what it covers: one or more of AGREEMENT_SCOPES
  products: string[]
  terms_summary: string
  document_url?: string
  template_id?: string
  effective_from?: string
  effective_to?: string
}

// Which kinds cover products: a program agreement needs at least one; data sharing may name some; by default the rest
// none (an app's own tab lets a vendor agreement name some too: productKinds).
const PRODUCT_KINDS = ["program", "data_sharing"]

const proposalSchema = z
  .object({
    side: z.string(),
    target: z.string().min(1, "Choose who the agreement is with."),
    kind: z.string().min(1, "Choose the kind of agreement."),
    appId: z.string().min(1, "Choose the app it's for."),
    scopes: z.array(z.string()).min(1, "Choose what the agreement covers: at least one."),
    products: z.array(z.string()),
    terms: z.string().trim().min(10, "Summarise the terms, in 10 characters or more.").max(4000, "4,000 characters at most."),
    template: z.string(),
    document: z
      .string()
      .trim()
      .refine((u) => u === "" || /^https:\/\/\S+$/.test(u), "A link that starts with https://"),
    from: z.string(),
    to: z.string(),
  })
  .superRefine((v, ctx) => {
    if (v.kind === "program" && !v.products.length) ctx.addIssue({ code: "custom", path: ["products"], message: "A program agreement covers at least one product." })
    if (v.from && v.to && v.to < v.from) ctx.addIssue({ code: "custom", path: ["to"], message: "It ends after it starts." })
  })
type ProposalValues = z.input<typeof proposalSchema>

/** The drawer itself. `send` posts what was filled in; `productName` names a product id; `fixedApp` hides the App
 * field (an app's own tab: every target offers the one app). */
export function ProposeAgreementDrawer({
  title = "Propose agreement",
  description = "The other side accepts or declines it; it's in force once both sides have signed. Recorded in the audit trail.",
  targets,
  kinds,
  templates = [],
  initial,
  fixedApp = false,
  productName = (id) => id,
  productsFor,
  targetLabel,
  productKinds = PRODUCT_KINDS,
  send: post,
  onAdded,
  onClose,
}: {
  title?: string
  description?: string
  targets: ProposeTarget[]
  kinds: readonly string[]
  templates?: TemplateRow[]
  initial?: { target: string; products: string[] }
  fixedApp?: boolean
  productName?: (id: string) => string
  /** The products the kind can cover for this target's app; by default the app's, for kinds that take products. */
  productsFor?: (target: ProposeTarget, appId: string, kind: string) => string[]
  targetLabel?: (t: ProposeTarget) => string
  productKinds?: readonly string[]
  send: (body: ProposalBody) => Promise<Outcome>
  onAdded?: () => void
  onClose: () => void
}) {
  const sides = [...new Set(targets.map((t) => t.side))]
  const start = initial ? targets.find((t) => t.id === initial.target) : undefined
  const first = start ?? targets.find((t) => t.side === sides[0])
  const offered = (target: ProposeTarget | undefined, appId: string, kind: string) => {
    if (!target) return []
    if (productsFor) return productsFor(target, appId, kind)
    return productKinds.includes(kind) ? (target.apps.find((a) => a.id === appId)?.productIds ?? []) : []
  }
  const firstKind = kinds[0] ?? "program"
  const firstApp = first?.apps[0]?.id ?? ""
  const firstProducts = initial && start ? initial.products.filter((p) => offered(start, firstApp, firstKind).includes(p)) : []
  if (!targets.length) return null
  return (
    <FormDrawer
      id="propose-agreement"
      title={title}
      description={description}
      thing={kinds.length === 1 && kinds[0] === "msa" ? "MSA" : kinds.length === 1 && kinds[0] === "sla" ? "SLA" : "Agreement"}
      done="proposed"
      schema={proposalSchema}
      defaultValues={{ side: first?.side ?? "app", target: first?.id ?? "", kind: firstKind, appId: firstApp, scopes: [], products: firstProducts, terms: "", template: "", document: "", from: "", to: "" }}
      fields={{ target_id: "target", counterparty_entity_id: "target", app_id: "appId", terms_summary: "terms", document_url: "document", template_id: "template", effective_from: "from", effective_to: "to" }}
      onSubmit={(v) => {
        const target = targets.find((t) => t.id === v.target && t.side === v.side) ?? targets.find((t) => t.id === v.target)!
        const can = offered(target, v.appId, v.kind)
        return post({
          side: target.side,
          target_id: target.id,
          app_id: v.appId,
          kind: v.kind,
          // In the fixed list's order, whatever order they were ticked in.
          scopes: AGREEMENT_SCOPES.map((x) => x.key).filter((k) => v.scopes.includes(k)),
          products: v.products.filter((p) => can.includes(p)),
          terms_summary: v.terms,
          ...(v.document ? { document_url: v.document } : {}),
          ...(target.side === "counterparty" && v.template ? { template_id: v.template } : {}),
          ...(v.from ? { effective_from: v.from } : {}),
          ...(v.to ? { effective_to: v.to } : {}),
        })
      }}
      onAdded={onAdded}
      onClose={onClose}
    >
      <ProposalFields targets={targets} sides={sides} kinds={kinds} templates={templates} fixedApp={fixedApp} productName={productName} offered={offered} targetLabel={targetLabel} productKinds={productKinds} />
    </FormDrawer>
  )
}

function ProposalFields({
  targets,
  sides,
  kinds,
  templates,
  fixedApp,
  productName,
  offered,
  targetLabel,
  productKinds,
}: {
  targets: ProposeTarget[]
  sides: AgreementSide[]
  kinds: readonly string[]
  templates: TemplateRow[]
  fixedApp: boolean
  productName: (id: string) => string
  offered: (target: ProposeTarget | undefined, appId: string, kind: string) => string[]
  targetLabel?: (t: ProposeTarget) => string
  productKinds: readonly string[]
}) {
  const { watch, setValue, getValues } = useFormContext<ProposalValues>()
  const side = watch("side") as AgreementSide
  const targetId = watch("target")
  const kind = watch("kind")
  const appId = watch("appId")
  const mine = targets.filter((t) => t.side === side)
  const target = mine.find((t) => t.id === targetId)
  const products = offered(target, appId, kind)
  // Another side, party, app or kind: what was picked under the old one no longer applies.
  const last = useRef({ side, targetId, appId, kind })
  useEffect(() => {
    const was = last.current
    last.current = { side, targetId, appId, kind }
    if (was.side !== side) {
      const t = targets.find((x) => x.side === side)
      setValue("target", t?.id ?? "")
      setValue("appId", t?.apps[0]?.id ?? "")
    } else if (was.targetId !== targetId) {
      const t = targets.find((x) => x.id === targetId && x.side === side)
      setValue("appId", t?.apps[0]?.id ?? "")
      setValue("products", [])
    } else if (was.appId !== appId || was.kind !== kind) {
      setValue("products", getValues("products").filter((p) => products.includes(p)))
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [side, targetId, appId, kind])
  const usable = templates.filter((t) => t.active)
  const scopeOptions: Option[] = AGREEMENT_SCOPES.map((s) => ({ value: s.key, label: s.label }))
  return (
    <>
      {sides.length > 1 && <RadioField name="side" label="Propose as" options={sides.map((s) => ({ value: s, label: SIDE_WORD[s] }))} />}
      <SelectField name="target" label={side === "app" ? "Firm" : "Workspace"} options={mine.map((t) => ({ value: t.id, label: targetLabel ? targetLabel(t) : t.name }))} placeholder={side === "app" ? "Choose a firm" : "Choose a workspace"} />
      {kinds.length > 1 && <RadioField name="kind" label="Kind" options={kinds.map((k) => ({ value: k, label: AGREEMENT_KIND_LABELS[k] ?? k }))} />}
      {!fixedApp && <SelectField name="appId" label="App" description="Every agreement is for one app." options={(target?.apps ?? []).map((a) => ({ value: a.id, label: a.name }))} placeholder="Choose an app" />}
      <CheckboxGroupField name="scopes" label="Scope" description="What the agreement covers: at least one." options={scopeOptions} />
      {productKinds.includes(kind) &&
        (products.length ? (
          <CheckboxGroupField name="products" label="Products it covers" optional={kind !== "program"} options={products.map((p) => ({ value: p, label: productName(p) }))} />
        ) : (
          (fixedApp || appId) && (
            <p className="text-sm text-muted-foreground" data-propose-no-products>
              No products of this app are sponsored by this firm.
            </p>
          )
        ))}
      <TextareaField name="terms" label="Summary of the terms" rows={4} maxLength={4000} />
      {side === "counterparty" && usable.length > 0 && (
        <SelectField name="template" label="Starting document" optional none="None: a link below, or none" options={usable.map((t) => ({ value: t.id, label: `${t.name}, version ${t.version}` }))} />
      )}
      <TextField name="document" label="Document link" optional type="url" description="A link that starts with https://" />
      <TextField name="from" label="Effective from" optional type="date" />
      <TextField name="to" label="Until" optional type="date" />
    </>
  )
}

/** The Licences page's Propose agreement / MSA / SLA: posts to /api/agreements. `title` is the tab's button. */
export function ProposeSheet({
  targets,
  kinds,
  templates,
  open,
  title,
  onClose,
  onDone,
  fetcher,
}: {
  targets: ProposeTarget[]
  kinds: readonly string[]
  templates?: TemplateRow[]
  open: boolean
  title?: string
  onClose: () => void
  onDone: () => void
  fetcher?: typeof fetch
}) {
  if (!open) return null
  return <ProposeAgreementDrawer title={title} targets={targets} kinds={kinds} templates={templates} send={(b) => send("/api/agreements", b, { fetcher })} onAdded={onDone} onClose={onClose} />
}
