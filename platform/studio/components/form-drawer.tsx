"use client"

// Adding things (docs/reference/studio.md, "Adding things"), after GitLab Pajamas (MIT; guidance only, built here on
// shadcn and Radix):
// - The container is a drawer, our side sheet, while the list stays on the page (Pajamas, "Drawer").
//   Its title is the label of the button that opened it ("Add obligation"), with one optional line under it; the body
//   is one column that scrolls; the footer sticks to the bottom with the primary action first and Cancel after it,
//   left-aligned (Pajamas: a drawer's and a form's buttons are left-aligned, the submit first).
// - The form (Pajamas, "Forms"): labels on top, every field required unless its label says
//   "(optional)", the help text under the label, the error under the control. The primary action is never disabled to
//   show that something is missing: submitting checks the fields, shows each error on its field and moves to the first.
//   A field is checked when it is left (blur), then live while it is wrong. ⌘/Ctrl+Enter submits from anywhere in
//   the drawer; Enter submits from a single-line field (never from a multi-line one or a picker's search).
// - While saving the primary shows it and a second submit does nothing (no duplicates).
// - Unsaved changes (Pajamas, "Saving and feedback"): closing a drawer with changes in it (Escape, a
//   click outside, ✕, Cancel) asks first, in a small modal (Pajamas, "Modal"); leaving the page
//   asks the browser's own question. Nothing here saves by itself: financial data is never auto-saved.
// - After adding: when the new item will show in the list behind, the drawer closes, the list refreshes, the new row
//   is shaded for a moment (lib/highlight.ts) and a toast says "<Thing> added" with View. When it won't show (a search
//   hides it, or it lives elsewhere), the drawer stays open with a success alert and a link to it. "Add another"
//   (where offered) keeps the drawer open and empties it for the next one.
// - Every time the drawer opens, its fields start from their defaults.
import { createContext, useCallback, useContext, useEffect, useId, useRef, useState } from "react"
import { zodResolver } from "@hookform/resolvers/zod"
import { Loader2, Upload } from "lucide-react"
import { Controller, FormProvider, useForm, useFormContext, type FieldValues, type Path, type UseFormReturn } from "react-hook-form"
import { toast } from "sonner"
import type { z } from "zod"

import { rowMenuOpen } from "@/components/admin-kit"
import { Alert, AlertDescription } from "@/components/ui/alert"
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from "@/components/ui/alert-dialog"
import { Button } from "@/components/ui/button"
import { Checkbox } from "@/components/ui/checkbox"
import { Field, FieldDescription, FieldError, FieldLabel, FieldLegend, FieldSet } from "@/components/ui/field"
import { Input } from "@/components/ui/input"
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet"
import { Textarea } from "@/components/ui/textarea"
import { clearLists, highlightRow, revealRow, rowAppears } from "@/lib/highlight"
import { cn } from "@/lib/utils"

// ---- the drawer itself ----

/** The drawer's frame: a title (the button's label), an optional line under it, a body that scrolls, and a footer
 * that stays at the bottom. `onRequestClose` is asked on Escape, a click outside and ✕; it decides. */
export function Drawer({
  id,
  title,
  description,
  onRequestClose,
  footer,
  children,
  wide,
  onOpenAutoFocus,
  as = "div",
  formProps,
}: {
  id: string
  title: string
  description?: React.ReactNode
  onRequestClose: () => void
  footer?: React.ReactNode
  children: React.ReactNode
  wide?: boolean
  onOpenAutoFocus?: (e: Event) => void
  as?: "div" | "form"
  formProps?: React.ComponentProps<"form">
}) {
  const inner = (
    <>
      <SheetHeader className="shrink-0 border-b pr-12">
        <SheetTitle className="text-base">{title}</SheetTitle>
        {description ? <SheetDescription>{description}</SheetDescription> : <SheetDescription className="sr-only">{title}</SheetDescription>}
      </SheetHeader>
      <div className="flex min-h-0 flex-1 flex-col gap-5 overflow-y-auto p-4" data-drawer-body>
        {children}
      </div>
      {footer && (
        <div className="flex shrink-0 flex-wrap items-center gap-2 border-t bg-background p-4" data-drawer-footer>
          {footer}
        </div>
      )}
    </>
  )
  // Where the focus was when it opened (the button that opened it), to go back to when it closes: Radix would send it
  // to a DialogTrigger, and the studio's buttons open drawers through state instead.
  const [opener] = useState(() => (typeof document === "undefined" ? null : (document.activeElement as HTMLElement | null)))
  return (
    <Sheet open onOpenChange={(o) => !o && !rowMenuOpen() && onRequestClose()}>
      <SheetContent
        side="right"
        className={cn("w-full gap-0 p-0", wide ? "sm:max-w-xl" : "sm:max-w-md")}
        onOpenAutoFocus={onOpenAutoFocus}
        onCloseAutoFocus={(e) => {
          e.preventDefault()
          if (opener?.isConnected && opener !== document.body) opener.focus()
        }}
        data-form-drawer={id}
        data-admin-sheet={id}
      >
        {as === "form" ? (
          <form className="flex min-h-0 flex-1 flex-col" noValidate {...formProps}>
            {inner}
          </form>
        ) : (
          inner
        )}
      </SheetContent>
    </Sheet>
  )
}

/** The small modal that asks before changes are lost (Pajamas, saving and feedback: "Your changes are not saved").
 * Its buttons are right-aligned, the affirmative last (Pajamas, buttons in a modal). */
export function DiscardDialog({ open, onKeep, onDiscard }: { open: boolean; onKeep: () => void; onDiscard: () => void }) {
  return (
    <AlertDialog open={open} onOpenChange={(o) => !o && onKeep()}>
      <AlertDialogContent data-discard-dialog>
        <AlertDialogHeader>
          <AlertDialogTitle>Discard changes?</AlertDialogTitle>
          <AlertDialogDescription>Your changes are not saved. If you close this now, what you entered is lost.</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel onClick={onKeep} data-discard-keep>
            Keep editing
          </AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={onDiscard} data-discard-confirm>
            Discard changes
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}

/** While `dirty`, leaving or reloading the page asks the browser's own question first. */
export function useLeaveGuard(dirty: boolean) {
  useEffect(() => {
    if (!dirty) return
    const ask = (e: BeforeUnloadEvent) => {
      e.preventDefault()
      e.returnValue = ""
    }
    window.addEventListener("beforeunload", ask)
    return () => window.removeEventListener("beforeunload", ask)
  }, [dirty])
}

// ---- posting ----

/** What a drawer's submit came to. ok: added (`key` is the new row's key in the list behind; `visible: false` when the
 * list won't show it; `view` opens it; `keepOpen` when the drawer has something to show once, such as a secret). Not ok: Mynt's refusal, on the field it names (`field`) or above the form. */
export type Outcome =
  | { ok: true; message?: string; key?: string | null; visible?: boolean; keepOpen?: boolean; view?: { label: string; href?: string; onView?: () => void } | null; data?: Record<string, unknown> | null }
  | { ok: false; message: string; field?: string | null; data?: Record<string, unknown> | null }

export const UNREACHABLE = "Couldn't reach Mynt. Please try again."

/** Sends one change to a studio route and reads Mynt's answer as an Outcome: `{ ok }` and the new item's id, or its
 * message and the field it names (`field`, the request's own field name). A 401 signs the page out. */
export async function send(url: string, body: unknown, opts: { method?: string; fetcher?: typeof fetch; okWhen?: (data: Record<string, unknown>) => boolean } = {}): Promise<Outcome> {
  const fetcher = opts.fetcher ?? ((...a: Parameters<typeof fetch>) => fetch(...a))
  const res = await fetcher(url, { method: opts.method ?? "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }).catch(() => null)
  const data = (await res?.json().catch(() => null)) as Record<string, unknown> | null
  if (res?.status === 401 && typeof window !== "undefined") window.dispatchEvent(new Event("mynt:signed-out"))
  const message = typeof data?.message === "string" ? data.message : null
  if (!res?.ok || !data || (opts.okWhen && !opts.okWhen(data))) return { ok: false, message: message ?? UNREACHABLE, field: typeof data?.field === "string" ? data.field : null, data }
  const id = data.id ?? (data as { item?: { id?: unknown } }).item?.id
  return { ok: true, message: message ?? undefined, key: typeof id === "string" ? id : null, data }
}

// ---- the form drawer ----

type DrawerCtx = { formId: string; labels: Map<string, string> }
const Ctx = createContext<DrawerCtx | null>(null)

const camel = (s: string) => s.replace(/_([a-z])/g, (_, c: string) => c.toUpperCase())

/** Where a refusal belongs: the field it names (by its request name, `fields` mapping it, or the same in camelCase),
 * or the field whose label starts its message ("Example input: That isn't valid JSON."). */
export function fieldOf(out: { message: string; field?: string | null }, names: string[], labels: Map<string, string>, fields: Record<string, string> = {}) {
  const f = out.field ? (fields[out.field] ?? out.field) : null
  if (f && names.includes(f)) return { name: f, message: out.message }
  if (f && names.includes(camel(f))) return { name: camel(f), message: out.message }
  for (const [name, label] of labels) {
    const prefix = `${label}: `
    if (out.message.startsWith(prefix)) return { name, message: out.message.slice(prefix.length) }
  }
  return null
}

export type FormDrawerProps<S extends z.ZodType<FieldValues, FieldValues>> = {
  /** data-form-drawer */
  id: string
  /** The same words as the button that opened it ("Add obligation"). */
  title: string
  description?: React.ReactNode
  /** The primary action's label; the title by default. */
  submitLabel?: string
  /** What's added, for the toast: "Obligation" says "Obligation added". */
  thing: string
  /** The verb in the toast: "added" by default ("registered", "linked", "invited", "uploaded"…). */
  done?: string
  schema: S
  defaultValues: z.input<S>
  /** Sends the change. Its Outcome says whether the drawer closes (the new row shows behind it) or stays open. */
  onSubmit: (values: z.output<S>) => Promise<Outcome>
  /** After a success, before the drawer closes: refresh the list. */
  onAdded?: (out: Extract<Outcome, { ok: true }>, values: z.output<S>) => void
  onClose: () => void
  /** Offer "Add another" (repeat entry: obligations, parties, licences, risks, service types). */
  addAnother?: boolean
  /** A request field's name → the form field it belongs to, for Mynt's refusals that name one. */
  fields?: Record<string, string>
  wide?: boolean
  /** Shown above the fields (a note on what the drawer does that the description can't hold). */
  intro?: React.ReactNode
  children: React.ReactNode | ((form: UseFormReturn<z.input<S>, unknown, z.output<S>>) => React.ReactNode)
}

/** A drawer that adds something: the shared frame, the form's rules and what happens after (see the top of this file). */
export function FormDrawer<S extends z.ZodType<FieldValues, FieldValues>>(props: FormDrawerProps<S>) {
  const { id, title, description, submitLabel, thing, done = "added", schema, defaultValues, onSubmit, onAdded, onClose, addAnother, fields, wide, intro, children } = props
  const formId = useId()
  const labels = useRef(new Map<string, string>()).current
  const form = useForm<z.input<S>, unknown, z.output<S>>({
    resolver: zodResolver(schema as never) as never,
    defaultValues: defaultValues as never,
    mode: "onTouched",
    reValidateMode: "onChange",
    shouldFocusError: true,
  })
  const ref = useRef<HTMLFormElement>(null)
  const busy = useRef(false)
  const [saving, setSaving] = useState(false)
  const [alert, setAlert] = useState<string | null>(null)
  const [saved, setSaved] = useState<{ message: string; view?: Extract<Outcome, { ok: true }>["view"] } | null>(null)
  const [another, setAnother] = useState(false)
  const [asking, setAsking] = useState(false)
  const dirty = form.formState.isDirty
  useLeaveGuard(dirty)

  const focusFirst = useCallback(() => {
    // The first field's control (a field's own buttons, a picker's search, a radio), never a hidden or disabled one.
    const first = ref.current?.querySelector<HTMLElement>("[data-drawer-body] [data-form-field] :is(input, textarea, button):not([type=hidden]):not([disabled]):not([tabindex='-1']):not([aria-hidden=true])")
    first?.focus()
  }, [])

  const requestClose = () => {
    if (busy.current) return
    if (form.formState.isDirty) setAsking(true)
    else onClose()
  }

  const submit = form.handleSubmit(async (values) => {
    if (busy.current) return
    busy.current = true
    setSaving(true)
    setAlert(null)
    setSaved(null)
    let out: Outcome
    try {
      out = await onSubmit(values)
    } catch {
      out = { ok: false, message: UNREACHABLE }
    }
    // Whether the new row shows in the list behind: as the caller knows it, or as the refreshed list shows it.
    if (out.ok) {
      onAdded?.(out, values)
      if (out.visible === undefined && out.key && !another && !out.keepOpen) out = { ...out, visible: await rowAppears(out.key) }
    }
    busy.current = false
    setSaving(false)
    if (!out.ok) {
      const at = fieldOf(out, Object.keys(form.getValues() ?? {}), labels, fields)
      if (at) {
        form.setError(at.name as Path<z.input<S>>, { type: "server", message: at.message })
        form.setFocus(at.name as Path<z.input<S>>)
      } else setAlert(out.message)
      return
    }
    const words = `${thing} ${done}`
    const key = out.key
    const view =
      out.view ??
      (key && out.visible === false
        ? { label: "Show it in the list", onView: () => (clearLists(), void rowAppears(key).then((found) => found && (highlightRow(key), revealRow(key)))) }
        : key
          ? { label: "View", onView: () => revealRow(key) }
          : null)
    const showToast = () =>
      toast.success(words, {
        description: out.message && out.message !== words ? out.message : undefined,
        action: view ? { label: "View", onClick: () => (view.href ? window.location.assign(view.href) : view.onView?.()) } : undefined,
      })
    if (out.key && out.visible !== false) highlightRow(out.key)
    if (another) {
      form.reset(defaultValues as never)
      showToast()
      setTimeout(focusFirst, 0)
      return
    }
    if (out.visible === false || out.keepOpen) {
      form.reset(defaultValues as never)
      const said = out.message ?? `${words}.`
      setSaved({ message: out.view || out.keepOpen ? said : `${said} It isn't in the list on this page: a search, a filter or the list's paging hides it.`, view })
      return
    }
    showToast()
    onClose()
  })

  return (
    <Ctx.Provider value={{ formId, labels }}>
      <FormProvider {...form}>
        <Drawer
          id={id}
          title={title}
          description={description}
          wide={wide}
          onRequestClose={requestClose}
          onOpenAutoFocus={(e) => {
            e.preventDefault()
            focusFirst()
          }}
          as="form"
          formProps={{
            ref,
            id: formId,
            onSubmit: (e) => void submit(e),
            onKeyDown: (e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault()
                ref.current?.requestSubmit()
              }
            },
          }}
          footer={
            <>
              <Button type="submit" aria-disabled={saving || undefined} aria-busy={saving || undefined} data-sheet-submit data-busy={saving ? "" : undefined}>
                {saving && <Loader2 className="animate-spin" aria-hidden />}
                {submitLabel ?? title}
              </Button>
              <Button type="button" variant="outline" onClick={requestClose} data-sheet-cancel>
                Cancel
              </Button>
              {addAnother && (
                <label className="ml-auto flex items-center gap-2 text-sm" data-add-another>
                  <Checkbox checked={another} onCheckedChange={(c) => setAnother(c === true)} />
                  Add another
                </label>
              )}
            </>
          }
        >
          {alert && (
            <Alert variant="destructive" data-sheet-error>
              <AlertDescription className="text-destructive">{alert}</AlertDescription>
            </Alert>
          )}
          {saved && (
            <Alert role="status" data-sheet-result>
              <AlertDescription className="text-foreground">
                <p>{saved.message}</p>
                {saved.view &&
                  (saved.view.href ? (
                    <a className="font-medium text-link underline underline-offset-4" href={saved.view.href} data-saved-link>
                      {saved.view.label}
                    </a>
                  ) : (
                    <button type="button" className="font-medium text-link underline underline-offset-4" onClick={() => (onClose(), saved.view?.onView?.())} data-saved-link>
                      {saved.view.label}
                    </button>
                  ))}
              </AlertDescription>
            </Alert>
          )}
          {intro}
          {typeof children === "function" ? children(form) : children}
        </Drawer>
      </FormProvider>
      <DiscardDialog
        open={asking}
        onKeep={() => setAsking(false)}
        onDiscard={() => {
          setAsking(false)
          onClose()
        }}
      />
    </Ctx.Provider>
  )
}

// ---- fields, bound to the drawer's form ----

type Base = {
  name: string
  label: string
  /** Marked "(optional)"; every other field is required (Pajamas, forms). */
  optional?: boolean
  /** Help text, under the label. */
  description?: React.ReactNode
  className?: string
}

/** A field's frame: its label (with "(optional)"), help text, the control and its error. */
export function FormField({ name, label, optional, description, className, children }: Base & { children: (p: { id: string; invalid: boolean; describedBy?: string }) => React.ReactNode }) {
  const ctx = useContext(Ctx)
  const { getFieldState, formState } = useFormContext()
  const fid = `${ctx?.formId ?? "f"}-${name}`
  ctx?.labels.set(name, label)
  const { error } = getFieldState(name, formState)
  const described = [description ? `${fid}-help` : null, error ? `${fid}-error` : null].filter(Boolean).join(" ") || undefined
  return (
    <Field data-invalid={error ? "true" : undefined} data-form-field={name} className={className}>
      <FieldLabel htmlFor={fid}>
        {label}
        {optional && <span className="font-normal text-muted-foreground">(optional)</span>}
      </FieldLabel>
      {description && <FieldDescription id={`${fid}-help`}>{description}</FieldDescription>}
      {children({ id: fid, invalid: Boolean(error), describedBy: described })}
      <FieldError id={`${fid}-error`} data-field-error={name}>
        {error?.message}
      </FieldError>
    </Field>
  )
}

/** A single-line field. */
export function TextField({ type = "text", placeholder, maxLength, autoComplete, inputMode, min, max, step, ...base }: Base & { type?: "text" | "email" | "url" | "date" | "number" | "tel"; placeholder?: string; maxLength?: number; autoComplete?: string; inputMode?: React.HTMLAttributes<HTMLInputElement>["inputMode"]; min?: string | number; max?: string | number; step?: string | number }) {
  const { register } = useFormContext()
  return (
    <FormField {...base}>
      {({ id, invalid, describedBy }) => (
        <Input id={id} type={type} placeholder={placeholder} maxLength={maxLength} autoComplete={autoComplete} inputMode={inputMode} min={min} max={max} step={step} aria-invalid={invalid || undefined} aria-describedby={describedBy} data-field={base.name} {...register(base.name)} />
      )}
    </FormField>
  )
}

/** A multi-line field (notes, reasons): Enter makes a new line; ⌘/Ctrl+Enter submits. */
export function TextareaField({ rows = 3, placeholder, maxLength, mono, ...base }: Base & { rows?: number; placeholder?: string; maxLength?: number; mono?: boolean }) {
  const { register } = useFormContext()
  return (
    <FormField {...base}>
      {({ id, invalid, describedBy }) => <Textarea id={id} rows={rows} placeholder={placeholder} maxLength={maxLength} className={cn(mono && "font-mono text-xs")} aria-invalid={invalid || undefined} aria-describedby={describedBy} data-field={base.name} {...register(base.name)} />}
    </FormField>
  )
}

export type Option = { value: string; label: string; description?: string; disabled?: boolean }

// Radix Select keeps "" for "nothing chosen"; an optional select's "none" item stands for it.
const NONE = "__none__"

/** A choice from a short list (shadcn's Select). With `none`, an optional select offers that label for "nothing". */
export function SelectField({ options, placeholder = "Choose one", none, ...base }: Base & { options: readonly Option[]; placeholder?: string; none?: string }) {
  const { control } = useFormContext()
  return (
    <FormField {...base}>
      {({ id, invalid, describedBy }) => (
        <Controller
          control={control}
          name={base.name}
          render={({ field }) => (
            <Select value={field.value ? String(field.value) : none ? NONE : ""} onValueChange={(v) => field.onChange(v === NONE ? "" : v)} name={field.name}>
              <SelectTrigger id={id} ref={field.ref} onBlur={field.onBlur} aria-invalid={invalid || undefined} aria-describedby={describedBy} data-field={base.name}>
                <SelectValue placeholder={placeholder} />
              </SelectTrigger>
              <SelectContent>
                {none && <SelectItem value={NONE}>{none}</SelectItem>}
                {options.map((o) => (
                  <SelectItem key={o.value} value={o.value} disabled={o.disabled}>
                    {o.label}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          )}
        />
      )}
    </FormField>
  )
}

/** One of a few choices, each with a line about it (radio buttons). */
export function RadioField({ options, name, label, optional, description, className }: Base & { options: readonly Option[] }) {
  const ctx = useContext(Ctx)
  const { control, getFieldState, formState } = useFormContext()
  const fid = `${ctx?.formId ?? "f"}-${name}`
  ctx?.labels.set(name, label)
  const { error } = getFieldState(name, formState)
  return (
    <FieldSet data-invalid={error ? "true" : undefined} data-form-field={name} className={className}>
      <FieldLegend>
        {label}
        {optional && <span className="ml-1 font-normal text-muted-foreground">(optional)</span>}
      </FieldLegend>
      {description && <FieldDescription>{description}</FieldDescription>}
      <Controller
        control={control}
        name={name}
        render={({ field }) => (
          <RadioGroup value={field.value ?? ""} onValueChange={field.onChange} onBlur={field.onBlur} aria-invalid={error ? true : undefined} aria-describedby={error ? `${fid}-error` : undefined} data-field={name}>
            {options.map((o, i) => (
              <label key={o.value} className="flex items-start gap-2 text-sm" data-option={o.value}>
                <RadioGroupItem value={o.value} disabled={o.disabled} ref={i === 0 ? field.ref : undefined} className="mt-0.5" />
                <span className="flex flex-col gap-0.5">
                  <span>{o.label}</span>
                  {o.description && <span className="text-xs text-muted-foreground">{o.description}</span>}
                </span>
              </label>
            ))}
          </RadioGroup>
        )}
      />
      <FieldError id={`${fid}-error`} data-field-error={name}>
        {error?.message}
      </FieldError>
    </FieldSet>
  )
}

/** A yes/no, its label beside the box. */
export function CheckboxField({ name, label, description, className }: Omit<Base, "optional">) {
  const ctx = useContext(Ctx)
  const { control } = useFormContext()
  const fid = `${ctx?.formId ?? "f"}-${name}`
  ctx?.labels.set(name, label)
  return (
    <Controller
      control={control}
      name={name}
      render={({ field }) => (
        <div className={cn("flex items-start gap-2", className)} data-form-field={name}>
          <Checkbox id={fid} checked={Boolean(field.value)} onCheckedChange={(c) => field.onChange(c === true)} onBlur={field.onBlur} ref={field.ref} className="mt-0.5" data-field={name} />
          <div className="flex flex-col gap-1">
            <FieldLabel htmlFor={fid} className="font-normal">
              {label}
            </FieldLabel>
            {description && <FieldDescription className="mt-0">{description}</FieldDescription>}
          </div>
        </div>
      )}
    />
  )
}

/** Several of a few choices (checkboxes under one legend); its value is the list of chosen values. */
export function CheckboxGroupField({ options, name, label, optional, description, className }: Base & { options: readonly Option[] }) {
  const ctx = useContext(Ctx)
  const { control, getFieldState, formState } = useFormContext()
  const fid = `${ctx?.formId ?? "f"}-${name}`
  ctx?.labels.set(name, label)
  const { error } = getFieldState(name, formState)
  return (
    <FieldSet data-invalid={error ? "true" : undefined} data-form-field={name} className={className}>
      <FieldLegend>
        {label}
        {optional && <span className="ml-1 font-normal text-muted-foreground">(optional)</span>}
      </FieldLegend>
      {description && <FieldDescription>{description}</FieldDescription>}
      <Controller
        control={control}
        name={name}
        render={({ field }) => {
          const picked: string[] = Array.isArray(field.value) ? field.value : []
          return (
            <div className="flex flex-col gap-2" data-field={name}>
              {options.map((o, i) => (
                <label key={o.value} className="flex items-start gap-2 text-sm" data-option={o.value}>
                  <Checkbox
                    checked={picked.includes(o.value)}
                    disabled={o.disabled}
                    ref={i === 0 ? field.ref : undefined}
                    onCheckedChange={(c) => field.onChange(c === true ? [...picked, o.value] : picked.filter((v) => v !== o.value))}
                    onBlur={field.onBlur}
                    aria-invalid={error ? true : undefined}
                    aria-describedby={error ? `${fid}-error` : undefined}
                    className="mt-0.5"
                  />
                  <span className="flex flex-col gap-0.5">
                    <span>{o.label}</span>
                    {o.description && <span className="text-xs text-muted-foreground">{o.description}</span>}
                  </span>
                </label>
              ))}
            </div>
          )
        }}
      />
      <FieldError id={`${fid}-error`} data-field-error={name}>
        {error?.message}
      </FieldError>
    </FieldSet>
  )
}

/** The `send` for a drawer whose list may hide the new row (a search, a filter): visible says whether it shows. */
export const shown = (out: Outcome, visible: boolean): Outcome => (out.ok ? { ...out, visible } : out)

const bytesWords = (n: number) => (n >= 1048576 ? `${(n / 1048576).toFixed(1)} MB` : n >= 1024 ? `${Math.round(n / 1024)} KB` : `${n} bytes`)

/** A file, dropped on the zone or chosen: a form field (its value is the File). Checked when the form is sent (its
 * schema), never by a disabled button. */
export function FileField({ name, label, accept, description, optional }: { name: string; label: string; accept?: string; description?: React.ReactNode; optional?: boolean }) {
  const { control } = useFormContext()
  const input = useRef<HTMLInputElement>(null)
  const [over, setOver] = useState(false)
  return (
    <FormField name={name} label={label} description={description} optional={optional}>
      {({ id, invalid, describedBy }) => (
        <Controller
          control={control}
          name={name}
          render={({ field }) => {
            const file = field.value as File | null
            const pick = (f: File | null | undefined) => {
              if (!f) return
              field.onChange(f)
              field.onBlur()
            }
            return (
              <div
                className={cn("flex flex-col items-center gap-2 rounded-lg border-2 border-dashed p-6 text-center text-sm", over && "border-primary bg-muted", invalid && "border-destructive")}
                onDragOver={(e) => {
                  e.preventDefault()
                  setOver(true)
                }}
                onDragLeave={() => setOver(false)}
                onDrop={(e) => {
                  e.preventDefault()
                  setOver(false)
                  pick(e.dataTransfer.files?.[0])
                }}
                data-drop-zone
              >
                <Upload className="size-5 text-muted-foreground" aria-hidden />
                <span data-chosen-file>{file ? `${file.name} · ${bytesWords(file.size)}` : "Drag a file here, or choose one"}</span>
                <Button id={id} ref={field.ref} type="button" variant="outline" size="sm" onClick={() => input.current?.click()} aria-invalid={invalid || undefined} aria-describedby={describedBy} data-choose-file>
                  Choose file
                </Button>
                <input ref={input} type="file" className="sr-only" tabIndex={-1} accept={accept} onChange={(e) => pick(e.target.files?.[0])} aria-label="File to upload" data-field={name} />
              </div>
            )
          }}
        />
      )}
    </FormField>
  )
}
