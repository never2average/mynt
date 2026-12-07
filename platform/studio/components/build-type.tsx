"use client"

// The Build page's Type: what's being built is one of three things, an app, a financial product or a service, picked
// from one labelled dropdown in the composer ("Type: App"), each choice with a line saying what it is. And what
// Service adds to the page: the service type and region picker (Mynt's admin-defined service types, each with its
// licence prerequisite), its two tabs (Service types; Requested service types) and the Request a service type sheet
// (request_service_type: a name, what it does, one example input and one example output, each entered as a few
// fields with an example value and sent as a JSON object).
// Server-renderable for the tests.
import { useEffect, useMemo, useState } from "react"
import { AppWindow, Check, ChevronDown, Landmark, Plus, Search, ServerCog, Trash2, type LucideIcon } from "lucide-react"
import { Controller, useFieldArray, useFormContext } from "react-hook-form"
import { z } from "zod"

import { AdminTable } from "@/components/admin-kit"
import { FormDrawer, send, TextareaField, TextField } from "@/components/form-drawer"
import { Label } from "@/components/ui/label"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select"
import { matches, TOOLBAR_ROW, TOOLBAR_SEARCH } from "@/components/list-layout"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Input } from "@/components/ui/input"
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover"
import { Skeleton } from "@/components/ui/skeleton"
import { categoryLabel } from "@/lib/marketplace"
import {
  BUILD_TYPE_DESCRIPTIONS,
  BUILD_TYPE_LABELS,
  BUILD_TYPES,
  isBuildType,
  licencePrerequisite,
  typeChoiceId,
  type BuildType,
  type ServiceTypeChoice,
  type ServiceTypeRequest,
} from "@/lib/services"
import { cn } from "@/lib/utils"

export const BUILD_TYPE_ICONS: Record<BuildType, LucideIcon> = { app: AppWindow, product: Landmark, service: ServerCog }

// ---- the composer's Type dropdown ----

/** "App ▾" (read out as "Type: App"): a labelled button opening the three choices as a radio group, each with what it is. */
export function TypeMenu({ type, onType }: { type: BuildType; onType: (t: BuildType) => void }) {
  const Current = BUILD_TYPE_ICONS[type]
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" size="sm" variant="outline" className="h-8 shrink-0 gap-1.5" aria-label={`Type: ${BUILD_TYPE_LABELS[type]}`} data-type-trigger data-type={type}>
          <Current aria-hidden className="size-3.5" />
          <span className="text-xs" data-type-label>
            {BUILD_TYPE_LABELS[type]}
          </span>
          <ChevronDown className="size-3.5 opacity-60" aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" sideOffset={6} className="w-[22rem] p-1.5" data-type-menu>
        <p className="px-2 pt-1 pb-1.5 text-xs font-medium text-muted-foreground">What are you building?</p>
        <DropdownMenuRadioGroup value={type} onValueChange={(v) => isBuildType(v) && v !== type && onType(v)} aria-label="What to build" className="flex flex-col gap-0.5">
          {BUILD_TYPES.map((t) => {
            const Icon = BUILD_TYPE_ICONS[t]
            const picked = t === type
            return (
              // One tile per choice: its icon, its name and what it is, and a tick on the one picked. The radio dot the
              // menu draws by default is hidden; the item keeps its radio role and checked state for screen readers.
              <DropdownMenuRadioItem
                key={t}
                value={t}
                className="items-center gap-3 rounded-md px-2 py-2 pl-2 data-[state=checked]:bg-accent/60 [&>span:first-child]:hidden"
                data-type-option={t}
              >
                <span
                  className={`flex size-9 shrink-0 items-center justify-center rounded-md border ${picked ? "border-primary/40 bg-primary/10 text-primary" : "bg-muted/50 text-muted-foreground"}`}
                  aria-hidden
                >
                  <Icon className="size-4" />
                </span>
                <span className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="text-sm leading-tight font-medium" data-type-option-label>
                    {BUILD_TYPE_LABELS[t]}
                  </span>
                  <span className="text-xs leading-snug whitespace-normal text-muted-foreground" data-type-option-description>
                    {BUILD_TYPE_DESCRIPTIONS[t]}
                  </span>
                </span>
                {picked ? <Check className="size-4 shrink-0 text-primary" aria-hidden /> : <span className="size-4 shrink-0" aria-hidden />}
              </DropdownMenuRadioItem>
            )
          })}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

// ---- Service: the service type and region picker ----

export function serviceTypeLabel(picked: string | null, types: readonly ServiceTypeChoice[] | null): string {
  if (!picked) return "Pick a service type"
  const t = types?.find((x) => typeChoiceId(x) === picked)
  return t ? `${t.name} · ${t.region}` : picked
}

export function ServiceTypePicker({
  types,
  picked,
  onPick,
  onRequest,
}: {
  types: ServiceTypeChoice[] | null
  picked: string | null
  onPick: (id: string) => void
  onRequest?: () => void
}) {
  const [query, setQuery] = useState("")
  const [open, setOpen] = useState(false)
  const shown = (types ?? []).filter((t) => matches(query, t.name, t.key, t.region, categoryLabel(t.category), t.description))
  const regions = [...new Set(shown.map((t) => t.region))].sort()
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button type="button" size="sm" variant="ghost" className="h-8 max-w-64 gap-1.5" aria-label={`Service type: ${serviceTypeLabel(picked, types)}`} data-service-type-picker>
          <ServerCog />
          <span className="truncate text-xs" data-service-type-label>
            {serviceTypeLabel(picked, types)}
          </span>
          <ChevronDown className="size-3.5 opacity-60" />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="flex w-96 flex-col gap-2 p-2" data-service-type-menu>
        <Input value={query} onChange={(e) => setQuery(e.target.value)} placeholder="Search service types" aria-label="Search service types to pick" className="h-8" />
        <div className="max-h-72 overflow-y-auto" role="radiogroup" aria-label="Service types">
          {types === null ? (
            <Skeleton className="m-2 h-4" data-loading />
          ) : !shown.length ? (
            <p className="p-2 text-sm text-muted-foreground">{types.length ? "No service types match." : "Mynt has no service types yet. Request one."}</p>
          ) : (
            regions.map((region) => (
              <div key={region} data-picker-region={region}>
                <p className="px-2 pt-2 pb-1 text-xs font-medium text-muted-foreground">Region: {region}</p>
                {shown
                  .filter((t) => t.region === region)
                  .map((t) => {
                    const id = typeChoiceId(t)
                    const on = id === picked
                    return (
                      <button
                        key={id}
                        type="button"
                        role="radio"
                        aria-checked={on}
                        onClick={() => {
                          onPick(id)
                          setOpen(false)
                        }}
                        className="flex w-full items-start gap-2 rounded-md px-2 py-1.5 text-left text-sm hover:bg-muted"
                        data-service-type-option={id}
                      >
                        <span className={cn("mt-0.5 flex size-4 shrink-0 items-center justify-center rounded-full border", on && "border-primary bg-primary text-primary-foreground")}>{on && <Check className="size-3" />}</span>
                        <span className="flex min-w-0 flex-1 flex-col">
                          <span className="truncate">{t.name}</span>
                          <span className="text-xs text-muted-foreground" data-licence-prerequisite>
                            {licencePrerequisite(t)}
                          </span>
                        </span>
                      </button>
                    )
                  })}
              </div>
            ))
          )}
        </div>
        {onRequest && (
          <Button
            type="button"
            size="sm"
            variant="ghost"
            className="h-8 justify-start border-t"
            onClick={() => {
              setOpen(false)
              onRequest()
            }}
            data-picker-request-type
          >
            <Plus />
            Request a service type
          </Button>
        )}
      </PopoverContent>
    </Popover>
  )
}

// ---- Service's tabs ----

function PanelTable({ id, query, onQuery, searchLabel, cta, children }: { id: string; query: string; onQuery: (q: string) => void; searchLabel: string; cta?: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="flex h-full min-h-0 flex-col gap-3 p-3" data-panel-list={id}>
      <div className={TOOLBAR_ROW} data-toolbar>
        <div className={TOOLBAR_SEARCH}>
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input value={query} onChange={(e) => onQuery(e.target.value)} placeholder={searchLabel} aria-label={searchLabel} className="pl-8" />
        </div>
        {cta}
      </div>
      <div className="min-h-0 flex-1 overflow-auto rounded-lg border" data-table-view>
        {children}
      </div>
    </div>
  )
}

function RequestButton({ onRequest }: { onRequest: () => void }) {
  return (
    <Button onClick={onRequest} data-request-service-type>
      <Plus />
      Request a service type
    </Button>
  )
}

/** Mynt's service types: what a service can be, each with its region and its licence prerequisite. Use picks one. */
export function ServiceTypesTab({ types, picked, onUse, onRequest }: { types: ServiceTypeChoice[] | null; picked: string | null; onUse: (t: ServiceTypeChoice) => void; onRequest?: () => void }) {
  const [query, setQuery] = useState("")
  const shown = useMemo(() => (types ?? []).filter((t) => matches(query, t.name, t.key, t.region, categoryLabel(t.category), t.description)), [types, query])
  return (
    <PanelTable id="service-types" query={query} onQuery={setQuery} searchLabel="Search service types" cta={onRequest && <RequestButton onRequest={onRequest} />}>
      {types === null ? (
        <Skeleton className="m-3 h-4" data-loading />
      ) : (
        <AdminTable
          head={["Service type", "Region", "Category", "What it does", "Licence prerequisite", ""]}
          rowKeys={shown.map(typeChoiceId)}
          rows={shown.map((t) => [
            <span key="n" className="flex flex-col">
              {t.name}
              <code className="text-xs font-normal text-muted-foreground">{t.key}</code>
            </span>,
            t.region,
            categoryLabel(t.category),
            <span key="d" className="block max-w-80 truncate" title={t.description}>
              {t.description || "Not described"}
            </span>,
            <span key="l" data-licence-prerequisite>
              {licencePrerequisite(t)}
            </span>,
            <span key="a" className="flex justify-end">
              <Button size="sm" variant="outline" onClick={() => onUse(t)} disabled={typeChoiceId(t) === picked} data-use-service-type={typeChoiceId(t)}>
                {typeChoiceId(t) === picked ? "Picked" : "Use"}
              </Button>
            </span>,
          ])}
          empty={types.length ? "No service types match." : "Mynt has no service types yet. Request one."}
        />
      )}
    </PanelTable>
  )
}

const day = (iso: string | null) => (iso ? iso.slice(0, 10) : "—")

/** The service types this account (or its firm) asked Mynt for, with where each stands. `admin`: every request, with who asked. */
export function TypeRequestsTable({ requests, onOpen, admin = false }: { requests: ServiceTypeRequest[]; onOpen?: (r: ServiceTypeRequest) => void; admin?: boolean }) {
  return (
    <AdminTable
      head={admin ? ["Requested", "Name", "Region", "Firm", "Requested by", "Status"] : ["Requested", "Name", "Region", "Status", "Mynt's answer"]}
      rowKeys={requests.map((r) => r.id)}
      onRow={onOpen ? (i) => onOpen(requests[i]) : undefined}
      rows={requests.map((r) => {
        const name = onOpen ? (
          <button key="n" type="button" className="text-left underline-offset-4 hover:underline" onClick={() => onOpen(r)} data-open-type-request={r.id}>
            {r.name}
          </button>
        ) : (
          r.name
        )
        const status = (
          <span key="s" data-request-status={r.status}>
            {r.statusWords}
          </span>
        )
        return admin
          ? [day(r.requestedAt), name, r.region, r.firm ?? "No firm", r.requestedBy ?? "Not known", status]
          : [day(r.requestedAt), name, r.region, status, r.status === "defined" ? `Defined as ${r.serviceTypeKey ?? "a service type"}` : (r.decisionNote ?? "Not answered yet")]
      })}
      empty={admin ? "Nobody has asked for a service type." : "You haven't asked Mynt for a service type."}
    />
  )
}

export function TypeRequestsTab({ requests, onRequest }: { requests: ServiceTypeRequest[] | null; onRequest?: () => void }) {
  const [query, setQuery] = useState("")
  const shown = useMemo(() => (requests ?? []).filter((r) => matches(query, r.name, r.region, r.statusWords, r.whatItDoes)), [requests, query])
  return (
    <PanelTable id="service-type-requests" query={query} onQuery={setQuery} searchLabel="Search your requested service types" cta={onRequest && <RequestButton onRequest={onRequest} />}>
      {requests === null ? (
        <p className="p-4 text-sm text-muted-foreground" data-requests-unavailable>
          Not available. Requesting a service type comes with Mynt&apos;s next update.
        </p>
      ) : (
        <TypeRequestsTable requests={shown} />
      )}
    </PanelTable>
  )
}

// ---- Request a service type ----

// The example input and output, as rows of fields (a name, what kind of value, an example) instead of raw JSON: each
// becomes one key of the example object Mynt takes (request_service_type's example_input and example_output).
export const EXAMPLE_KINDS = ["text", "number", "yes_no", "date", "list"] as const
export type ExampleKind = (typeof EXAMPLE_KINDS)[number]
export const EXAMPLE_KIND_LABELS: Record<ExampleKind, string> = { text: "Text", number: "Number", yes_no: "Yes or no", date: "Date", list: "List" }
export type ExampleRow = { name: string; kind: ExampleKind; example: string }

const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/
const DATE = /^\d{4}-\d{2}-\d{2}$/
const YES = /^(yes|true)$/i
const NO = /^(no|false)$/i

/** What a row's example is, as a JSON value; null when it can't be one (its error says why). */
export function exampleValue(r: ExampleRow): unknown {
  const v = r.example.trim()
  switch (r.kind) {
    case "number":
      return v && Number.isFinite(Number(v)) ? Number(v) : null
    case "yes_no":
      return YES.test(v) ? true : NO.test(v) ? false : null
    case "date":
      return DATE.test(v) ? v : null
    case "list":
      return v.split(",").map((x) => x.trim()).filter(Boolean)
    default:
      return v
  }
}
/** The example object the rows make. */
export const exampleObject = (rows: ExampleRow[]) => Object.fromEntries(rows.map((r) => [r.name.trim(), exampleValue(r)]))

const EXAMPLE_ERRORS: Record<ExampleKind, string> = { text: "Give an example.", number: "A number, for example 42.", yes_no: "Yes or no.", date: "A date as YYYY-MM-DD.", list: "Values separated by commas." }
const exampleRows = z.array(z.object({ name: z.string(), kind: z.enum(EXAMPLE_KINDS), example: z.string() })).superRefine((rows, ctx) => {
  if (!rows.length) ctx.addIssue({ code: "custom", message: "Add at least one field." })
  const seen = new Set<string>()
  rows.forEach((r, i) => {
    const name = r.name.trim()
    if (!name) ctx.addIssue({ code: "custom", path: [i, "name"], message: "Name the field." })
    else if (!FIELD_NAME.test(name)) ctx.addIssue({ code: "custom", path: [i, "name"], message: "Letters, digits and underscores, like postcode." })
    else if (seen.has(name)) ctx.addIssue({ code: "custom", path: [i, "name"], message: "Each field has its own name." })
    seen.add(name)
    const v = exampleValue(r)
    if (v === null || v === "" || (Array.isArray(v) && !v.length)) ctx.addIssue({ code: "custom", path: [i, "example"], message: EXAMPLE_ERRORS[r.kind] })
  })
})
const requestTypeSchema = z.object({
  name: z.string().trim().min(3, "Give it a name (at least 3 characters).").max(120, "120 characters at most."),
  what: z.string().trim().min(10, "Say what it does (at least 10 characters).").max(2000, "2,000 characters at most."),
  region: z
    .string()
    .trim()
    .refine((r) => /^[A-Za-z]{2}$/.test(r), "Two letters, for example US."),
  input: exampleRows,
  output: exampleRows,
})
const blankRow = (): ExampleRow => ({ name: "", kind: "text", example: "" })

/** One example's fields: a row per field (name, kind, example), with Add field and Remove. */
function ExampleFields({ name, label, description }: { name: "input" | "output"; label: string; description: string }) {
  const { control, register, getFieldState, formState } = useFormContext<z.input<typeof requestTypeSchema>>()
  const { fields, append, remove } = useFieldArray({ control, name })
  const whole = getFieldState(name, formState).error
  const err = (i: number, part: "name" | "example") => getFieldState(`${name}.${i}.${part}`, formState).error?.message
  return (
    <fieldset className="flex min-w-0 flex-col gap-2" data-form-field={name} data-example-fields={name}>
      <legend className="mb-1 text-sm font-medium">{label}</legend>
      <p className="-mt-1 text-xs text-muted-foreground">{description}</p>
      {fields.map((f, i) => (
        <div key={f.id} className="flex flex-col gap-2 rounded-md border p-3" data-example-row={i}>
          <div className="grid grid-cols-[minmax(0,1fr)_8rem] gap-2">
            <div className="flex min-w-0 flex-col gap-1">
              <Label htmlFor={`${name}-${f.id}-name`} className="text-xs font-normal text-muted-foreground">
                Field name
              </Label>
              <Input id={`${name}-${f.id}-name`} aria-invalid={err(i, "name") ? true : undefined} data-field={`${name}.${i}.name`} {...register(`${name}.${i}.name`)} />
            </div>
            <div className="flex min-w-0 flex-col gap-1" data-form-field={`${name}.${i}.kind`}>
              <Label htmlFor={`${name}-${f.id}-kind`} className="text-xs font-normal text-muted-foreground">
                Kind
              </Label>
              <Controller
                control={control}
                name={`${name}.${i}.kind`}
                render={({ field }) => (
                  <Select value={field.value} onValueChange={field.onChange} name={field.name}>
                    <SelectTrigger id={`${name}-${f.id}-kind`} ref={field.ref} onBlur={field.onBlur} data-field={`${name}.${i}.kind`}>
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      {EXAMPLE_KINDS.map((k) => (
                        <SelectItem key={k} value={k}>
                          {EXAMPLE_KIND_LABELS[k]}
                        </SelectItem>
                      ))}
                    </SelectContent>
                  </Select>
                )}
              />
            </div>
          </div>
          {err(i, "name") && (
            <p role="alert" className="text-xs text-destructive" data-field-error={`${name}.${i}.name`}>
              {err(i, "name")}
            </p>
          )}
          <div className="flex min-w-0 flex-col gap-1">
            <Label htmlFor={`${name}-${f.id}-example`} className="text-xs font-normal text-muted-foreground">
              Example value
            </Label>
            <Input id={`${name}-${f.id}-example`} aria-invalid={err(i, "example") ? true : undefined} data-field={`${name}.${i}.example`} {...register(`${name}.${i}.example`)} />
          </div>
          {err(i, "example") && (
            <p role="alert" className="text-xs text-destructive" data-field-error={`${name}.${i}.example`}>
              {err(i, "example")}
            </p>
          )}
          <div>
            <Button type="button" variant="ghost" size="sm" onClick={() => remove(i)} data-remove-example-field={`${name}.${i}`}>
              <Trash2 />
              Remove field
            </Button>
          </div>
        </div>
      ))}
      {whole?.message && !fields.length && (
        <p role="alert" className="text-xs text-destructive" data-field-error={name}>
          {whole.message}
        </p>
      )}
      <div>
        <Button type="button" variant="outline" size="sm" onClick={() => append(blankRow())} data-add-example-field={name}>
          <Plus />
          Add field
        </Button>
      </div>
    </fieldset>
  )
}

/** Request a service type: its name, what it does, its region, and one example of what it takes in and gives back,
 * each a few fields (a name, a kind, an example value). */
export function RequestServiceTypeSheet({ open, onClose, onDone, fetcher }: { open: boolean; onClose: () => void; onDone?: () => void; fetcher?: typeof fetch }) {
  if (!open) return null
  return (
    <FormDrawer
      id="request-service-type"
      title="Request a service type"
      description="Service types are defined by Mynt's admins. Say what yours is called and does, with one example of what it takes in and gives back. An admin defines it from your request, or declines with a reason."
      thing="Service type request"
      done="sent"
      schema={requestTypeSchema}
      defaultValues={{ name: "", what: "", region: "US", input: [blankRow()], output: [blankRow()] }}
      fields={{ what_it_does: "what", example_input: "input", example_output: "output" }}
      onSubmit={async (v) => {
        const out = await send("/api/services/types", { name: v.name, what_it_does: v.what, region: v.region.toUpperCase(), example_input: exampleObject(v.input), example_output: exampleObject(v.output) }, { fetcher })
        const id = (out.data?.request as { id?: unknown } | null | undefined)?.id
        return out.ok && typeof id === "string" ? { ...out, key: id } : out
      }}
      onAdded={() => onDone?.()}
      onClose={onClose}
    >
      <TextField name="name" label="Name" description="What the service type is called, for example Proof of address" maxLength={120} />
      <TextareaField name="what" label="What it does" maxLength={2000} />
      <TextField name="region" label="Region" description="Two letters, for example US" maxLength={2} />
      <ExampleFields name="input" label="Example input" description="The fields the service takes in, each with an example value." />
      <ExampleFields name="output" label="Example output" description="The fields it gives back, each with an example value." />
    </FormDrawer>
  )
}
