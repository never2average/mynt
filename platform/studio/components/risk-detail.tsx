"use client"

// One risk in full (lib/risk-detail.ts; Mynt's get_risk), one component for the three places it shows: the platform
// admin's Risk register (/platform/risk-register/<id>, RiskDetailPage), and a sheet opened from a row of an app's
// Security & risk tab or a product's Risk tab (RiskDetailSheet). The house detail layout (components/admin-kit.tsx
// AdminDetail): a metadata card on top ("‹short id› · ‹risk area› · ‹title›", the status in words, the facts in
// their order: Status · Inherent · Control · Residual · Owner · Next review · Treatment due · Linked, and the
// labelled actions), a tab selector, and each tab a table:
// - Scoring: three tables (Impact factors, Likelihood factors, Control factors), each captioned with its formula in
//   words, with Add factor,
// - Treatment: the tasks that bring the risk down, with Add treatment task, and Make this a control on a done task,
// - Controls: what keeps it down, with Add control,
// - Linked: what it's about, each item linked where it has a page, with Link item,
// - History: every change from the audit trail, with the scores before → after.
// Tabs only show; every change opens a sheet, which posts to the risk's own route and shows Mynt's answer in its
// words: the card's and each tab's own are labelled buttons, a row's are in its actions menu (Edit factor, Remove
// factor, Update task, Make this a control, Update control, Retire control, Remove link). Each table fits the page:
// one-line cells cut short with their text in a title, and the one column a row is read for (a rationale, a note,
// what changed) wrapping. Whoever can't change the register (Mynt's can_manage) reads it: no row menus and no
// action buttons but Copy link. Levels, statuses and results are always in words; nothing unmeasured is ever 0. Server-renderable.
import Link from "next/link"
import { useRouter } from "next/navigation"
import { useCallback, useEffect, useRef, useState } from "react"
import { useFormContext } from "react-hook-form"
import { z } from "zod"
import { CheckCircle2, ClipboardCheck, Copy, Link2, ListPlus, Plus, ShieldPlus, XCircle } from "lucide-react"

import { ACTIONS, AdminDetail, AdminNotReady, AdminTable, Clip, HIDE, RowActions, rowMenuOpen, TABLE_FRAME, useAdminData, WRAP } from "@/components/admin-kit"
import { FormDrawer, SelectField, send, TextareaField, TextField } from "@/components/form-drawer"
import { PickerField } from "@/components/search-picker"
import { ReviewRiskSheet } from "@/components/risk-register"
import { Button } from "@/components/ui/button"
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import {
  beforeAfterWords,
  CONTROL_KIND_LABELS,
  CONTROL_KINDS,
  CONTROL_TEST_LABELS,
  CONTROL_TEST_RESULTS,
  dueWords,
  FACTOR_KIND_LABELS,
  FACTOR_KINDS,
  factorCaption,
  LINK_TARGET_LABELS,
  LINK_TARGETS,
  linkHref,
  NAME_HIDDEN,
  NOT_TESTED,
  ownerWords,
  riskFacts,
  riskHeading,
  sourceWords,
  TREATMENT_EFFECTIVENESS,
  TREATMENT_EFFECTIVENESS_LABELS,
  TREATMENT_STATUS_LABELS,
  TREATMENT_STATUSES,
  whenWords,
  type Control,
  type ControlKind,
  type Factor,
  type FactorKind,
  type LinkTarget,
  type RiskDetailChange,
  type RiskDetailData,
  type RiskLink,
  type Treatment,
} from "@/lib/risk-detail"
import { adminHref } from "@/lib/admin"
import { areaOfRisk, RISK_CATEGORY_LABELS, RISK_STATUS_LABELS } from "@/lib/risk-register"

export const RISK_DETAIL_TABS = ["scoring", "treatment", "controls", "linked", "history"] as const
export type RiskDetailTab = (typeof RISK_DETAIL_TABS)[number]
export const RISK_DETAIL_TAB_LABELS: Record<RiskDetailTab, string> = { scoring: "Scoring", treatment: "Treatment", controls: "Controls", linked: "Linked", history: "History" }
export const FACTOR_HEAD = ["Factor", "Score", "Rationale", "Source", ACTIONS] as const
export const TREATMENT_HEAD = ["Task", "Owner", "Due", "Status", "Progress", "Effectiveness", ACTIONS] as const
export const CONTROL_HEAD = ["Control", "Kind", "Last tested", "Result", "From task", ACTIONS] as const
export const LINKED_HEAD = ["Type", "Item", "Note", ACTIONS] as const
export const HISTORY_HEAD = ["When", "Who", "What changed", "Score before → after"] as const
// Each table's columns: one wraps (what the row is read for), the rest are one line; the least needed give way on
// a narrow page or sheet.
const FACTOR_COLS = ["w-[24%]", "w-20", WRAP, "w-[24%]", null] as const
const TREATMENT_COLS = ["w-[24%]", `w-32 ${HIDE.wide}`, "w-36", "w-24", WRAP, `w-[20%] ${HIDE.wider}`, null] as const
const CONTROL_COLS = [WRAP, "w-[22%]", "w-28", "w-28", `w-[18%] ${HIDE.wide}`, null] as const
const LINKED_COLS = ["w-36", "w-[30%]", WRAP, null] as const
const HISTORY_COLS = ["w-40", "w-[16%]", WRAP, "w-[30%]"] as const

/** Where the detail's sheets post, and where it reads from: the platform admin's route for any risk an admin opens,
 * else the route under the risk's own app or product. */
export type RiskDetailWhere = "platform" | "studio"
export function riskDetailRoute(where: RiskDetailWhere, subject: { type: string; id: string }, riskId: string): string {
  const risk = encodeURIComponent(riskId)
  if (where === "platform") return `/api/admin/risks/${risk}`
  return subject.type === "app" ? `/api/apps/${encodeURIComponent(subject.id)}/risks/${risk}` : `/api/products/${encodeURIComponent(subject.id)}/risks/${risk}`
}
/** The address Copy link copies: the risk's page on the platform, or the app's or product's tab with the risk open. */
export const riskDetailHref = (where: RiskDetailWhere, riskId: string) => (where === "platform" ? `/platform/risk-register/${encodeURIComponent(riskId)}` : `?risk=${encodeURIComponent(riskId)}`)
/** The whole address to copy from where the reader is: the page's own on the platform; elsewhere the tab they are on, with the risk named. */
export function riskDetailLink(where: RiskDetailWhere, riskId: string, at: { origin: string; pathname: string; search: string }): string {
  if (where === "platform") return `${at.origin}${riskDetailHref(where, riskId)}`
  const query = new URLSearchParams(at.search)
  query.set("risk", riskId)
  return `${at.origin}${at.pathname}?${query.toString()}`
}

type Open =
  | { sheet: "review" }
  | { sheet: "factor"; kind: FactorKind; factor?: Factor }
  | { sheet: "remove-factor"; factor: Factor }
  | { sheet: "treatment"; treatment?: Treatment }
  | { sheet: "control"; control?: Control; fromTask?: Treatment }
  | { sheet: "retire-control"; control: Control }
  | { sheet: "link" }
  | { sheet: "unlink"; link: RiskLink }
  | { sheet: "status"; status: "accepted" | "closed" }
export type RiskDetailSheetName = Open["sheet"]

const SCORES = [1, 2, 3, 4, 5]
const scoreOptions = SCORES.map((n) => ({ value: String(n), label: `${n} of 5` }))
const ownerOptions = (owners: { userId: string; name: string }[]) => owners.map((o) => ({ value: o.userId, label: o.name }))

type DrawerProps = { route: string; fetcher?: typeof fetch; onDone: () => void; onClose: () => void }
const post = (route: string, change: RiskDetailChange, fetcher?: typeof fetch) => send(route, change, { fetcher })

const factorSchema = z.object({
  name: z.string().trim().min(2, "Name the factor, in 2 characters or more.").max(200, "200 characters at most."),
  score: z.string().min(1, "Choose a score."),
  rationale: z.string().trim().max(2000, "2,000 characters at most."),
  source: z.string().trim().max(500, "500 characters at most."),
})

/** Add factor (or Edit factor): what explains one of the risk's three scores. */
function FactorDrawer({ kind, factor, route, fetcher, onDone, onClose }: DrawerProps & { kind: FactorKind; factor?: Factor }) {
  const source = factor?.source ? (factor.source.kind === "link" ? factor.source.url : `${factor.source.targetType}:${factor.source.targetId}`) : ""
  return (
    <FormDrawer
      id="risk-factor"
      title={factor ? "Edit factor" : "Add factor"}
      description={SHEET_TEXT.factor.description}
      thing="Factor"
      done={factor ? "saved" : "added"}
      schema={factorSchema}
      defaultValues={{ name: factor?.name ?? "", score: String(factor?.score ?? 3), rationale: factor?.rationale ?? "", source }}
      addAnother={!factor}
      onSubmit={(v) => {
        const fields = { name: v.name, score: Number(v.score), rationale: v.rationale, source: v.source }
        return post(route, factor ? { action: "update_factor", factor_id: factor.id, ...fields } : { action: "add_factor", kind, ...fields }, fetcher)
      }}
      onAdded={onDone}
      onClose={onClose}
    >
      <TextField name="name" label="Factor" maxLength={200} />
      <SelectField name="score" label="Score" description={kind === "control" ? "1: not working. 5: working fully." : kind === "impact" ? "1: negligible. 5: severe." : "1: rare. 5: almost certain."} options={scoreOptions} />
      <TextareaField name="rationale" label="Rationale" optional maxLength={2000} />
      <TextField name="source" label="Source" optional description="An https link, or something on Mynt as type:id, like app:<id> or agreement_audit:<id>." maxLength={500} />
    </FormDrawer>
  )
}

const treatmentSchema = z.object({
  title: z.string().trim().min(3, "Say what the task is, in 3 characters or more.").max(200, "200 characters at most."),
  owner: z.string(),
  due: z.string(),
  status: z.string(),
  progress: z.string().trim().max(2000, "2,000 characters at most."),
  effectiveness: z.string(),
  effectivenessNote: z.string().trim().max(2000, "2,000 characters at most."),
})

/** Add treatment task (or Update task): who owns it, when it's due, where it stands and, once done, whether it worked. */
function TreatmentDrawer({ treatment, owners, route, fetcher, onDone, onClose }: DrawerProps & { treatment?: Treatment; owners: { userId: string; name: string }[] }) {
  return (
    <FormDrawer
      id="risk-treatment"
      title={treatment ? "Update task" : "Add treatment task"}
      description={SHEET_TEXT.treatment.description}
      thing="Treatment task"
      done={treatment ? "saved" : "added"}
      schema={treatmentSchema}
      defaultValues={{ title: treatment?.title ?? "", owner: "", due: treatment?.due ?? "", status: treatment?.status ?? "todo", progress: treatment?.progressNote ?? "", effectiveness: treatment?.effectiveness ?? "not_assessed", effectivenessNote: treatment?.effectivenessNote ?? "" }}
      addAnother={!treatment}
      fields={{ owner_user_id: "owner", progress_note: "progress", effectiveness_note: "effectivenessNote" }}
      onSubmit={(v) => {
        const done = v.status === "done"
        const base = { title: v.title, ...(v.owner ? { owner_user_id: v.owner } : {}), due: v.due, progress_note: v.progress }
        return post(
          route,
          treatment
            ? { action: "update_treatment", treatment_id: treatment.id, ...base, status: v.status as Treatment["status"], effectiveness: (done ? v.effectiveness : "not_assessed") as Treatment["effectiveness"], effectiveness_note: done ? v.effectivenessNote : "" }
            : { action: "add_treatment", ...base },
          fetcher,
        )
      }}
      onAdded={onDone}
      onClose={onClose}
    >
      {(form) => {
        const done = form.watch("status") === "done"
        return (
          <>
            <TextField name="title" label="Task" maxLength={200} />
            {owners.length > 0 && <SelectField name="owner" label="Owner" optional none={treatment?.owner ? `Keep ${treatment.owner.name ?? "the current owner"}` : "You"} options={ownerOptions(owners)} />}
            <TextField name="due" label="Due" optional type="date" />
            {treatment && <SelectField name="status" label="Status" options={TREATMENT_STATUSES.map((s) => ({ value: s, label: TREATMENT_STATUS_LABELS[s] }))} />}
            <TextareaField name="progress" label="Progress" optional maxLength={2000} />
            {treatment && done && (
              <>
                <SelectField name="effectiveness" label="Effectiveness" description="Whether the task worked, now that it's done." options={TREATMENT_EFFECTIVENESS.map((s) => ({ value: s, label: TREATMENT_EFFECTIVENESS_LABELS[s] }))} />
                <TextareaField name="effectivenessNote" label="Why" optional maxLength={2000} />
              </>
            )}
          </>
        )
      }}
    </FormDrawer>
  )
}

const controlSchema = z
  .object({
    name: z.string().trim().min(3, "Name the control, in 3 characters or more.").max(200, "200 characters at most."),
    kind: z.string().min(1, "Choose its kind."),
    description: z.string().trim().max(4000, "4,000 characters at most."),
    tested: z.string(),
    result: z.string(),
  })
  .superRefine((v, ctx) => {
    if (v.result && !v.tested) ctx.addIssue({ code: "custom", path: ["tested"], message: "Give the date it was tested, for its result." })
  })

/** Add control, Make this a control (from a done task) or Update control. */
function ControlDrawer({ control, fromTask, route, fetcher, onDone, onClose }: DrawerProps & { control?: Control; fromTask?: Treatment }) {
  return (
    <FormDrawer
      id="risk-control"
      title={control ? "Update control" : fromTask ? "Make this a control" : "Add control"}
      description={SHEET_TEXT.control.description}
      thing="Control"
      done={control ? "saved" : "added"}
      schema={controlSchema}
      defaultValues={{ name: control?.name ?? fromTask?.title ?? "", kind: control?.kind ?? "preventive", description: control?.description ?? "", tested: control?.lastTestedAt ?? "", result: control?.testResult ?? "" }}
      addAnother={!control && !fromTask}
      fields={{ last_tested_at: "tested", test_result: "result" }}
      intro={
        fromTask ? (
          <p className="text-sm text-muted-foreground" data-from-task={fromTask.id}>
            From the finished task: {fromTask.title}
          </p>
        ) : null
      }
      onSubmit={(v) => {
        const fields = { name: v.name, kind: v.kind as ControlKind, description: v.description, last_tested_at: v.tested, ...(v.result && v.tested ? { test_result: v.result as NonNullable<Control["testResult"]> } : {}) }
        return post(route, control ? { action: "update_control", control_id: control.id, ...fields } : { action: "add_control", ...fields, ...(fromTask ? { source_treatment_id: fromTask.id } : {}) }, fetcher)
      }}
      onAdded={onDone}
      onClose={onClose}
    >
      <TextField name="name" label="Control" maxLength={200} />
      <SelectField name="kind" label="Kind" options={CONTROL_KINDS.map((k) => ({ value: k, label: CONTROL_KIND_LABELS[k] }))} />
      <TextareaField name="description" label="What it does" optional maxLength={4000} />
      <TextField name="tested" label="Last tested" optional type="date" />
      <SelectField name="result" label="Test result" optional none={NOT_TESTED} description="Needs the date it was tested." options={CONTROL_TEST_RESULTS.map((r) => ({ value: r, label: CONTROL_TEST_LABELS[r] }))} />
    </FormDrawer>
  )
}

const linkSchema = z
  .object({ type: z.string().min(1, "Choose what kind of item it is."), pick: z.string(), id: z.string().trim().max(200, "200 characters at most."), note: z.string().trim().max(1000, "1,000 characters at most.") })
  .superRefine((v, ctx) => {
    if (v.pick) return
    if (!v.id) ctx.addIssue({ code: "custom", path: ["pick"], message: "Choose the item to link." })
    else if (!/^[A-Za-z0-9_-]+$/.test(v.id)) ctx.addIssue({ code: "custom", path: ["id"], message: "Letters, digits, dashes and underscores only." })
  })

/** Link item: the kind of item, then the item itself from a searchable list (less what's already linked). Only a kind
 * Mynt offers nothing to pick from asks for the item's id. */
function LinkDrawer({ choices, linked, route, fetcher, onDone, onClose }: DrawerProps & { choices: RiskDetailData["linkChoices"]; linked: RiskLink[] }) {
  const first = LINK_TARGETS.find((t) => choices[t]?.length) ?? "app"
  const offeredOf = (type: LinkTarget) => (choices[type] ?? []).filter((c) => !linked.some((l) => l.targetType === type && l.targetId === c.id))
  return (
    <FormDrawer
      id="risk-link"
      title="Link item"
      description={SHEET_TEXT.link.description}
      thing="Item"
      done="linked"
      schema={linkSchema}
      defaultValues={{ type: first, pick: "", id: "", note: "" }}
      fields={{ target_type: "type", target_id: "pick" }}
      onSubmit={(v) => post(route, { action: "link", target_type: v.type as LinkTarget, target_id: v.pick || v.id, note: v.note }, fetcher)}
      onAdded={onDone}
      onClose={onClose}
    >
      {(form) => {
        const type = form.watch("type") as LinkTarget
        const offered = offeredOf(type)
        const hasChoices = (choices[type] ?? []).length > 0
        return (
          <>
            <LinkTypeField onType={() => (form.setValue("pick", ""), form.setValue("id", ""))} />
            {hasChoices ? (
              <PickerField name="pick" label={LINK_TARGET_LABELS[type]} options={offered.map((c) => ({ value: c.id, label: c.name }))} empty="Everything of this kind is already linked." searchLabel={`Search ${LINK_TARGET_LABELS[type].toLowerCase()}s`} />
            ) : (
              <TextField name="id" label={`${LINK_TARGET_LABELS[type]} id`} description="Mynt lists nothing of this kind to pick here: give its id on Mynt. You can link what you can read." maxLength={200} />
            )}
            {!hasChoices && <FieldErrorFor name="pick" />}
            <TextareaField name="note" label="Note" optional maxLength={1000} />
          </>
        )
      }}
    </FormDrawer>
  )
}

function LinkTypeField({ onType }: { onType: () => void }) {
  const { watch } = useFormContext()
  const type = watch("type") as string
  const seen = useRef(type)
  useEffect(() => {
    if (seen.current !== type) onType()
    seen.current = type
  }, [type, onType])
  return <SelectField name="type" label="Type" options={LINK_TARGETS.map((t) => ({ value: t, label: LINK_TARGET_LABELS[t] }))} />
}

/** A form-level error for a field that isn't on screen (the id field stands in for the picker). */
function FieldErrorFor({ name }: { name: string }) {
  const { getFieldState, formState } = useFormContext()
  const { error } = getFieldState(name, formState)
  return error ? (
    <p role="alert" className="-mt-3 text-xs text-destructive" data-field-error={name}>
      {error.message}
    </p>
  ) : null
}

const reasonSchema = z.object({ reason: z.string().trim().min(3, "Say why, in 3 characters or more.").max(2000, "2,000 characters at most.") })

/** A change that needs a reason (Retire control, Close risk, Accept risk). */
function ReasonDrawer({ id, title, description, label, hint, thing, done, change, route, fetcher, onDone, onClose }: DrawerProps & { id: string; title: string; description: string; label: string; hint: string; thing: string; done: string; change: (reason: string) => RiskDetailChange }) {
  return (
    <FormDrawer id={id} title={title} description={description} thing={thing} done={done} schema={reasonSchema} defaultValues={{ reason: "" }} fields={{ note: "reason" }} onSubmit={(v) => post(route, change(v.reason), fetcher)} onAdded={onDone} onClose={onClose}>
      <TextareaField name="reason" label={label} description={hint} maxLength={2000} />
    </FormDrawer>
  )
}

/** A change that only needs a yes (Remove factor, Remove link). */
function ConfirmDrawer({ id, title, description, what, submit, thing, done, change, route, fetcher, onDone, onClose }: DrawerProps & { id: string; title: string; description: string; what: string; submit: string; thing: string; done: string; change: RiskDetailChange }) {
  return (
    <FormDrawer id={id} title={title} submitLabel={submit} description={description} thing={thing} done={done} schema={z.object({})} defaultValues={{}} onSubmit={() => post(route, change, fetcher)} onAdded={onDone} onClose={onClose}>
      <p className="text-sm">{what}</p>
    </FormDrawer>
  )
}

const SHEET_TEXT: Record<Exclude<RiskDetailSheetName, "review">, { title: (o: Open) => string; description: string }> = {
  factor: {
    title: (o) => (o.sheet === "factor" && o.factor ? "Edit factor" : "Add factor"),
    description: "A factor explains one of the risk's three scores. It doesn't set the score: that changes with Review risk. Recorded in the risk's history.",
  },
  "remove-factor": { title: () => "Remove factor", description: "The factor leaves the table. The risk's scores stay, and the audit trail keeps what the factor was." },
  treatment: { title: (o) => (o.sheet === "treatment" && o.treatment ? "Update task" : "Add treatment task"), description: "A task that brings the risk down: who owns it, when it's due, where it stands and, once done, whether it worked." },
  control: {
    title: (o) => (o.sheet === "control" && o.control ? "Update control" : o.sheet === "control" && o.fromTask ? "Make this a control" : "Add control"),
    description: "A control keeps the risk down: what it does, its kind, and when it was last tested and how that went. How well the controls work together is the risk's control effectiveness, set with Review risk.",
  },
  "retire-control": { title: () => "Retire control", description: "The control stays listed, marked retired, and can't be changed again." },
  link: { title: () => "Link item", description: "What this risk is about: an app, a product, a vendor's service, an agreement, an oversight audit, an audit-trail entry, a risk model or a firm." },
  unlink: { title: () => "Remove link", description: "Only the link goes: the risk and the item it pointed at stay as they are." },
  status: { title: (o) => (o.sheet === "status" && o.status === "closed" ? "Close risk" : "Accept risk"), description: "Say why. The note is kept with the change in the risk's history." },
}

/** The detail: metadata card, tab selector, the tab's table, and the sheets its labelled actions open. */
export function RiskDetailView({
  data,
  where,
  backLabel = "Back to the risk register",
  onBack = () => undefined,
  onChanged = () => undefined,
  initialTab = "scoring",
  sheet = null,
  fetcher,
}: {
  data: RiskDetailData
  where: RiskDetailWhere
  backLabel?: string
  onBack?: () => void
  onChanged?: () => void
  initialTab?: RiskDetailTab
  sheet?: Open | null
  fetcher?: typeof fetch
}) {
  const { detail, owners } = data
  const { risk, canManage } = detail
  const [tab, setTab] = useState<RiskDetailTab>(initialTab)
  const [open, setOpen] = useState<Open | null>(sheet)
  const [copied, setCopied] = useState(false)
  const route = riskDetailRoute(where, detail.subject, risk.id)
  const show = (o: Open) => setOpen(o)
  // Each drawer refreshes the detail as soon as its change is made, and closes on its own.
  const close = () => setOpen(null)
  const drawer = { route, fetcher, onDone: onChanged, onClose: close }
  const copy = () => {
    void navigator.clipboard?.writeText(riskDetailLink(where, risk.id, window.location)).then(() => setCopied(true))
  }
  // A row's actions menu, for whoever keeps the register; a reader's rows have none (the card says "Read-only for you").
  const menu = (name: string, ...items: React.ComponentProps<typeof RowActions>["actions"]) => <RowActions key="a" name={name} actions={canManage ? items : []} />
  // The risk's category and its mitigation, which the register's row no longer spells out.
  const more: [string, string][] = [
    ["Category", RISK_CATEGORY_LABELS[risk.category]],
    ["Mitigation", risk.mitigation ?? "None recorded"],
  ]
  const toolbar = (button: React.ReactNode) => (canManage ? <div className="flex justify-end border-b p-2">{button}</div> : null)
  // A tab's call to action, in its toolbar and again in its empty state (Pajamas: one create button).
  const addTreatment = (where: "cta" | "empty") => (
    <Button onClick={() => show({ sheet: "treatment" })} data-add-treatment={where === "cta" ? "" : undefined} data-empty-cta={where === "empty" ? "" : undefined}>
      <ListPlus /> Add treatment task
    </Button>
  )
  const addControl = (where: "cta" | "empty") => (
    <Button onClick={() => show({ sheet: "control" })} data-add-control={where === "cta" ? "" : undefined} data-empty-cta={where === "empty" ? "" : undefined}>
      <ShieldPlus /> Add control
    </Button>
  )
  const linkItem = (where: "cta" | "empty") => (
    <Button onClick={() => show({ sheet: "link" })} data-link-item={where === "cta" ? "" : undefined} data-empty-cta={where === "empty" ? "" : undefined}>
      <Link2 /> Link item
    </Button>
  )
  return (
    <>
      <AdminDetail
        backLabel={backLabel}
        onBack={onBack}
        title={riskHeading(risk)}
        subtitle={`${RISK_STATUS_LABELS[risk.status]}${detail.subject.type === "platform" ? " · On Mynt's own register" : ` · On the register of ${detail.subject.type === "app" ? "the app" : "the product"} ${detail.subject.name}`}${canManage ? "" : " · Read-only for you"}`}
        fields={[...riskFacts(detail), ...more].map(([label, value]) => [
          label,
          <span key={label} className="block whitespace-normal" title={value} data-risk-fact={label}>
            {value}
          </span>,
        ])}
        actions={
          <>
            {canManage && (
              <>
                <Button variant="outline" onClick={() => show({ sheet: "review" })} data-risk-action="review">
                  <ClipboardCheck /> Review risk
                </Button>
                <Button variant="outline" onClick={() => show({ sheet: "treatment" })} data-risk-action="add-treatment">
                  <ListPlus /> Add treatment task
                </Button>
                <Button variant="outline" onClick={() => show({ sheet: "control" })} data-risk-action="add-control">
                  <ShieldPlus /> Add control
                </Button>
                <Button variant="outline" onClick={() => show({ sheet: "link" })} data-risk-action="link">
                  <Link2 /> Link item
                </Button>
                {risk.status !== "closed" && (
                  <Button variant="outline" onClick={() => show({ sheet: "status", status: "closed" })} data-risk-action="close">
                    <XCircle /> Close risk
                  </Button>
                )}
                {risk.status !== "accepted" && risk.status !== "closed" && (
                  <Button variant="outline" onClick={() => show({ sheet: "status", status: "accepted" })} data-risk-action="accept">
                    <CheckCircle2 /> Accept risk
                  </Button>
                )}
              </>
            )}
            <Button variant="outline" onClick={copy} data-risk-action="copy-link" data-href={riskDetailHref(where, risk.id)}>
              <Copy /> {copied ? "Link copied" : "Copy link"}
            </Button>
          </>
        }
        tabs={RISK_DETAIL_TABS.map((t) => ({ id: t, label: RISK_DETAIL_TAB_LABELS[t] }))}
        tab={tab}
        onTab={setTab}
      >
        {tab === "scoring" ? (
          <div className="flex flex-col gap-4 p-3" data-risk-tab="scoring">
            {FACTOR_KINDS.map((kind) => {
              const list = detail.scoring[kind]
              return (
                <section key={kind} className="flex flex-col gap-1" data-factor-table={kind}>
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <h3 className="text-sm font-semibold">{FACTOR_KIND_LABELS[kind]}</h3>
                    {canManage && (
                      <Button variant="outline" onClick={() => show({ sheet: "factor", kind })} data-add-factor={kind}>
                        <Plus /> Add factor
                      </Button>
                    )}
                  </div>
                  <p className="text-xs text-muted-foreground" data-factor-caption={kind}>
                    {factorCaption(list)}
                  </p>
                  <div className={TABLE_FRAME}>
                    <AdminTable
                      head={FACTOR_HEAD}
                      cols={FACTOR_COLS}
                      rowKeys={list.factors.map((f) => f.id)}
                      rows={list.factors.map((f) => [
                        f.name,
                        `${f.score} of 5`,
                        f.rationale ?? "No rationale recorded",
                        f.source?.kind === "link" ? (
                          <a key="s" href={f.source.url} target="_blank" rel="noreferrer" className="block truncate underline underline-offset-2" title={f.source.url} data-factor-source="link">
                            {f.source.url}
                          </a>
                        ) : (
                          sourceWords(f.source)
                        ),
                        menu(
                          f.name,
                          { label: "Edit factor", onSelect: () => show({ sheet: "factor", kind, factor: f }), attrs: { "data-edit-factor": f.id } },
                          { label: "Remove factor", onSelect: () => show({ sheet: "remove-factor", factor: f }), destructive: true, attrs: { "data-remove-factor": f.id } },
                        ),
                      ])}
                      empty={`No ${FACTOR_KIND_LABELS[kind].toLowerCase()} recorded.`}
                    />
                  </div>
                </section>
              )
            })}
          </div>
        ) : tab === "treatment" ? (
          <div data-risk-tab="treatment">
            {toolbar(addTreatment("cta"))}
            <AdminTable
              head={TREATMENT_HEAD}
              cols={TREATMENT_COLS}
              rowKeys={detail.treatments.map((t) => t.id)}
              rows={detail.treatments.map((t) => [
                t.title,
                ownerWords(t.owner),
                <Clip key="d" text={dueWords(t)} className="tabular-nums" data-overdue={t.overdue ? "true" : undefined} />,
                <Clip key="s" text={TREATMENT_STATUS_LABELS[t.status]} data-treatment-status={t.status} />,
                t.progressNote ?? "No progress noted",
                `${TREATMENT_EFFECTIVENESS_LABELS[t.effectiveness]}${t.effectivenessNote ? `: ${t.effectivenessNote}` : ""}`,
                menu(
                  t.title,
                  { label: "Update task", onSelect: () => show({ sheet: "treatment", treatment: t }), attrs: { "data-update-treatment": t.id } },
                  t.status === "done" && !t.isControl ? { label: "Make this a control", onSelect: () => show({ sheet: "control", fromTask: t }), attrs: { "data-make-control": t.id } } : null,
                ),
              ])}
              empty={canManage ? { title: "Add a treatment task", body: "A task brings the risk down: who owns it, when it's due and, once done, whether it worked.", action: addTreatment("empty") } : "No treatment tasks yet."}
            />
          </div>
        ) : tab === "controls" ? (
          <div data-risk-tab="controls">
            {toolbar(addControl("cta"))}
            <AdminTable
              head={CONTROL_HEAD}
              cols={CONTROL_COLS}
              rowKeys={detail.controls.map((c) => c.id)}
              rows={detail.controls.map((c) => [
                <span key="n" className="block">
                  {c.name}
                  {c.retired && <span className="block text-xs font-normal text-muted-foreground">Retired{c.retired.reason ? `: ${c.retired.reason}` : ""}</span>}
                  {c.description && <span className="block text-xs font-normal text-muted-foreground">{c.description}</span>}
                </span>,
                CONTROL_KIND_LABELS[c.kind],
                c.lastTestedAt ?? NOT_TESTED,
                <Clip key="r" text={c.testResult ? CONTROL_TEST_LABELS[c.testResult] : NOT_TESTED} data-test-result={c.testResult ?? "not_tested"} />,
                c.fromTask ?? "Not from a task",
                // A retired control stays listed (its name says so) and can't be changed again: no menu.
                c.retired
                  ? null
                  : menu(
                      c.name,
                      { label: "Update control", onSelect: () => show({ sheet: "control", control: c }), attrs: { "data-update-control": c.id } },
                      { label: "Retire control", onSelect: () => show({ sheet: "retire-control", control: c }), destructive: true, attrs: { "data-retire-control": c.id } },
                    ),
              ])}
              empty={canManage ? { title: "Add a control", body: "A control keeps the risk down. Add one here, or make one from a finished treatment task.", action: addControl("empty") } : "No controls recorded."}
            />
          </div>
        ) : tab === "linked" ? (
          <div data-risk-tab="linked">
            {toolbar(linkItem("cta"))}
            <AdminTable
              head={LINKED_HEAD}
              cols={LINKED_COLS}
              rowKeys={detail.links.map((l) => l.id)}
              rows={detail.links.map((l) => {
                const href = linkHref(l, where)
                const name = l.name ?? NAME_HIDDEN
                return [
                  LINK_TARGET_LABELS[l.targetType],
                  href && l.name ? (
                    <Link key="i" href={href} className="block truncate underline underline-offset-2" title={name} data-linked-item={href}>
                      {name}
                    </Link>
                  ) : (
                    name
                  ),
                  l.note ?? "No note",
                  menu(name, { label: "Remove link", onSelect: () => show({ sheet: "unlink", link: l }), destructive: true, attrs: { "data-unlink": l.id } }),
                ]
              })}
              empty={canManage ? { title: "Link what this risk is about", body: "An app, a product, a vendor's service, an agreement, an audit, a risk model or a firm.", action: linkItem("empty") } : "Nothing linked yet."}
            />
          </div>
        ) : (
          <div data-risk-tab="history">
            <AdminTable
              head={HISTORY_HEAD}
              cols={HISTORY_COLS}
              rowKeys={detail.history.map((h) => h.key)}
              rows={[...detail.history].reverse().map((h) => [
                <Clip key="w" text={whenWords(h.at)} className="tabular-nums" />,
                h.who,
                <span key="c" className="block font-normal">
                  {h.what}
                  {h.note && <span className="block text-xs text-muted-foreground">Note: {h.note}</span>}
                </span>,
                <Clip key="s" text={beforeAfterWords(h)} className="tabular-nums" />,
              ])}
              empty="No history recorded."
            />
          </div>
        )}
      </AdminDetail>
      {canManage && (
        <>
          <ReviewRiskSheet subject={detail.subject} risk={open?.sheet === "review" ? risk : null} owners={owners} onClose={close} onDone={onChanged} fetcher={fetcher} withArea={detail.subject.type === "platform"} />
          {open?.sheet === "factor" && <FactorDrawer key={open.factor?.id ?? open.kind} kind={open.kind} factor={open.factor} {...drawer} />}
          {open?.sheet === "remove-factor" && (
            <ConfirmDrawer id="risk-remove-factor" title="Remove factor" description={SHEET_TEXT["remove-factor"].description} what={`Remove the factor “${open.factor.name}” (${open.factor.score} of 5)?`} submit="Remove factor" thing="Factor" done="removed" change={{ action: "remove_factor", factor_id: open.factor.id }} {...drawer} />
          )}
          {open?.sheet === "treatment" && <TreatmentDrawer key={open.treatment?.id ?? "new"} treatment={open.treatment} owners={owners} {...drawer} />}
          {open?.sheet === "control" && <ControlDrawer key={open.control?.id ?? open.fromTask?.id ?? "new"} control={open.control} fromTask={open.fromTask} {...drawer} />}
          {open?.sheet === "retire-control" && (
            <ReasonDrawer id="risk-retire-control" title="Retire control" description={SHEET_TEXT["retire-control"].description} label={`Why “${open.control.name}” is retired`} hint="Kept with the control." thing="Control" done="retired" change={(reason) => ({ action: "retire_control", control_id: open.control.id, reason })} {...drawer} />
          )}
          {open?.sheet === "link" && <LinkDrawer choices={data.linkChoices} linked={detail.links} {...drawer} />}
          {open?.sheet === "unlink" && (
            <ConfirmDrawer id="risk-unlink" title="Remove link" description={SHEET_TEXT.unlink.description} what={`Remove the link to ${LINK_TARGET_LABELS[open.link.targetType].toLowerCase()} “${open.link.name ?? open.link.targetId}”?`} submit="Remove link" thing="Link" done="removed" change={{ action: "unlink", link_id: open.link.id }} {...drawer} />
          )}
          {open?.sheet === "status" && (
            <ReasonDrawer
              id="risk-status"
              title={open.status === "closed" ? "Close risk" : "Accept risk"}
              description={SHEET_TEXT.status.description}
              label={open.status === "closed" ? "Why the risk is closed" : "Why the risk is accepted"}
              hint={open.status === "closed" ? "A closed risk is no longer reviewed." : "An accepted risk is lived with as it is: no more treatment is planned."}
              thing="Risk"
              done={open.status === "closed" ? "closed" : "accepted"}
              change={(note) => ({ action: "set_status", status: open.status, note })}
              {...drawer}
            />
          )}
        </>
      )}
    </>
  )
}

/** The platform admin's page for one risk (/platform/risk-register/<id>): Mynt's own, or an app's or a product's read-only. */
export function RiskDetailPage({ riskId }: { riskId: string; onBack?: () => void }) {
  const router = useRouter()
  const pick = useCallback((b: Record<string, unknown>) => (b.detail ? (b as unknown as RiskDetailData) : undefined), [])
  const { state, reload } = useAdminData(riskDetailRoute("platform", { type: "platform", id: "mynt" }, riskId), pick)
  if (state.kind !== "ready") return <AdminNotReady state={state} what="This risk" />
  // Back goes to the register's tab for the risk's own area.
  const area = areaOfRisk(state.data.detail.risk)
  return <RiskDetailView key={state.data.detail.risk.id} data={state.data} where="platform" onBack={() => router.push(`${adminHref("risk-register")}${area ? `?tab=${area}` : ""}`)} onChanged={reload} />
}

/** The same detail in a sheet, from a row of an app's or a product's register. */
export function RiskDetailSheet({ subject, riskId, onClose, onChanged }: { subject: { type: "app" | "product"; id: string }; riskId: string | null; onClose: () => void; onChanged?: () => void }) {
  return (
    // A row's actions menu open inside the sheet takes Escape and outside clicks itself: the sheet stays.
    <Sheet open={riskId !== null} onOpenChange={(o) => !o && !rowMenuOpen() && onClose()}>
      <SheetContent side="right" className="w-full overflow-y-auto sm:max-w-5xl" data-risk-detail-sheet={riskId ?? undefined}>
        <SheetHeader>
          <SheetTitle>Risk</SheetTitle>
          <SheetDescription>Its scores and what explains them, the work that brings it down, what keeps it down, what it&apos;s about, and every change.</SheetDescription>
        </SheetHeader>
        <div className="flex flex-1 flex-col px-4 pb-6">{riskId && <RiskDetailLoader key={riskId} subject={subject} riskId={riskId} onClose={onClose} onChanged={onChanged} />}</div>
      </SheetContent>
    </Sheet>
  )
}

function RiskDetailLoader({ subject, riskId, onClose, onChanged }: { subject: { type: "app" | "product"; id: string }; riskId: string; onClose: () => void; onChanged?: () => void }) {
  const pick = useCallback((b: Record<string, unknown>) => (b.detail ? (b as unknown as RiskDetailData) : undefined), [])
  const { state, reload } = useAdminData(riskDetailRoute("studio", subject, riskId), pick)
  return state.kind === "ready" ? (
    <RiskDetailView data={state.data} where="studio" backLabel="Back to the register" onBack={onClose} onChanged={() => (reload(), onChanged?.())} />
  ) : (
    <AdminNotReady state={state} what="This risk" />
  )
}
