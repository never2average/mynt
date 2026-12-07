"use client"

// Legal entities a workspace acts for (core/src/entity-drive.ts, core/src/secretarial.ts):
// - Settings → Entities (EntitiesTab): one table of the linked entities (name, legal form, documents, expiring,
//   secretarial overdue and due, your access), Link entity as its labelled call to action, each row's actions in its ⋯
//   menu (Open, Unlink), a click on a row opens the entity's page.
// - The entity's page (EntityPageView, /settings/entities/<id>): the metadata card on top (its facts and totals), then
//   four tabs, each a read view: Documents (the drive: components/entity-drive.tsx), Secretarial (its corporate
//   housekeeping calendar, kept apart from its products' compliance), Licences and Members. Changes are labelled
//   buttons opening sheets (Upload, New folder, Add obligation, Mark done with evidence); row actions are ⋯ menus.
// - SecretarialTable, read-only, is also a regulated firm's Secretarial tab in the platform admin.
// A figure Mynt doesn't give says "Not measured", never 0. Server-renderable for the tests.
import Link from "next/link"
import { useCallback, useEffect, useMemo, useState } from "react"
import { z } from "zod"
import { ArrowLeft, CalendarPlus, Link2 } from "lucide-react"

import { ACTIONS, AdminList, AdminPeek, AdminSheet, AdminTable, Clip, Field, fieldClass, FILLS, HIDE, NO_RESULTS, RowActions, TABLE_AREA, useAdminAction } from "@/components/admin-kit"
import { KpiRow } from "@/components/charts"
import { DriveBrowser } from "@/components/entity-drive"
import { DateRangeFilter } from "@/components/filter-controls"
import { FormDrawer, send, SelectField, TextareaField, TextField, type Option } from "@/components/form-drawer"
import { usePaged, matches } from "@/components/list-layout"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { PickerField } from "@/components/search-picker"
import { Skeleton } from "@/components/ui/skeleton"
import { Tab, TabList } from "@/components/ui/tabs"
import { Textarea } from "@/components/ui/textarea"
import type { Kpi } from "@/lib/dashboard-visual"
import {
  countOf,
  ENTITY_TAB_LABELS,
  ENTITY_TABS,
  FREQUENCIES,
  FREQUENCY_LABELS,
  NOT_MEASURED,
  OBLIGATION_STATUS_LABELS,
  OBLIGATION_STATUSES,
  type EntityOverview,
  type EntityTab,
  type Frequency,
  type Obligation,
  type ObligationStatus,
  type ObligationType,
  type Secretarial,
  type WorkspaceEntities,
  type WorkspaceEntity,
} from "@/lib/entities"
import { dateOf } from "@/lib/format-date"
import { cn } from "@/lib/utils"

const entityHref = (id: string, tab?: EntityTab) => `/settings/entities/${encodeURIComponent(id)}${tab && tab !== "documents" ? `?tab=${tab}` : ""}`
const kpi = (key: string, label: string, value: number | null): Kpi => ({ key, label, value, unit: "count", delta: null, spark: null, note: value == null ? NOT_MEASURED : "" })

// ---- Settings → Entities ----

export type EntitiesData = ({ supported: true } & WorkspaceEntities) | { supported: false; message?: string }

const accessWords = (e: WorkspaceEntity) => (e.canWrite ? "Keeps its records" : e.canRead ? "Reads its records" : "Listed only")
const secretarialWords = (e: WorkspaceEntity) =>
  !e.secretarial ? "Not shown to you" : e.secretarial.overdue ? `${e.secretarial.overdue} overdue` : e.secretarial.due ? `${e.secretarial.due} due` : e.secretarial.total ? "Nothing due" : "None yet"

export function EntitiesTab({ workspaceId, data, canManage, onChanged, onOpen }: { workspaceId: string; data: EntitiesData; canManage: boolean; onChanged: () => void; onOpen?: (id: string) => void }) {
  const [query, setQuery] = useState("")
  const [linking, setLinking] = useState(false)
  const [unlink, setUnlink] = useState<WorkspaceEntity | null>(null)
  const entities = data.supported ? data.entities : []
  const rows = useMemo(() => entities.filter((e) => matches(query, e.name, e.legalForm, e.status)), [entities, query])
  const { page, pages, shown, setPage } = usePaged(rows)
  const open = (id: string) => (onOpen ? onOpen(id) : window.location.assign(entityHref(id)))
  if (!data.supported) return <p className="py-6 text-sm text-muted-foreground" data-entities-unsupported>{data.message ?? "Legal entities come with Mynt's next update."}</p>
  const canLink = Boolean(data.ownFirm) || data.anyFirm
  const linkButton = (where: "cta" | "empty") => (
    <Button onClick={() => setLinking(true)} disabled={!canLink} title={canLink ? undefined : "An owner or admin of the workspace who is a member of a firm links it (or a Mynt admin)"} data-link-entity={where === "cta" ? "" : undefined} data-empty-cta={where === "empty" ? "" : undefined}>
      <Link2 />
      Link entity
    </Button>
  )
  return (
    <div className={FILLS} data-tab-panel="entities">
      <AdminList
        id="entities"
        search={query}
        onSearch={setQuery}
        searchLabel="Search entities by name"
        importable={false}
        cta={linkButton("cta")}
        page={page}
        pages={pages}
        total={rows.length}
        onPage={setPage}
      >
        <AdminTable
          head={["Entity", "Legal form", "Documents", "Expiring", "Secretarial", "Your access", ACTIONS]}
          cols={["w-[26%]", HIDE.wide, null, HIDE.wider, null, HIDE.wide, null]}
          rowKeys={shown.map((e) => e.entityId)}
          onRow={(i) => shown[i].canRead && open(shown[i].entityId)}
          opens={shown.map((e) => e.canRead)}
          empty={entities.length ? NO_RESULTS : { title: "Link your first entity", body: "A workspace acts for the firms linked here: each has a document drive and a secretarial calendar, kept apart from its products' compliance.", action: canLink ? linkButton("empty") : undefined }}
          rows={shown.map((e) => [
            e.name,
            e.legalForm?.replace(/_/g, " ") ?? "Not set",
            e.drive ? countOf(e.drive.files) : "Not shown to you",
            e.drive ? (e.drive.expired ? `${e.drive.expired} expired, ${countOf(e.drive.expiring)} soon` : countOf(e.drive.expiring)) : "Not shown to you",
            <span key="s" className={cn(e.secretarial?.overdue && "text-destructive")}>{secretarialWords(e)}</span>,
            accessWords(e),
            <RowActions
              key="a"
              name={e.name}
              actions={[e.canRead && { label: "Open", onSelect: () => open(e.entityId) }, canManage && { label: "Unlink from workspace", destructive: true, onSelect: () => setUnlink(e) }]}
            />,
          ])}
        />
      </AdminList>
      {linking && <LinkEntityDrawer workspaceId={workspaceId} data={data} onClose={() => setLinking(false)} onDone={onChanged} />}
      {unlink && <UnlinkEntitySheet workspaceId={workspaceId} entity={unlink} onClose={() => setUnlink(null)} onDone={onChanged} />}
    </div>
  )
}

const linkSchema = z.object({ entityId: z.string().min(1, "Choose a firm.") })

/** Link entity: a searchable list of the firms the caller may link (their own; every registered firm for a Mynt
 * admin), never an id to paste. */
export function LinkEntityDrawer({ workspaceId, data, onClose, onDone, fetcher }: { workspaceId: string; data: WorkspaceEntities; onClose: () => void; onDone: () => void; fetcher?: typeof fetch }) {
  const [firms, setFirms] = useState<{ id: string; name: string; note: string | null }[] | null>(data.anyFirm ? null : [])
  const [why, setWhy] = useState<string | null>(null)
  useEffect(() => {
    if (!data.anyFirm) return
    let live = true
    ;(async () => {
      const res = await (fetcher ?? fetch)("/api/admin/firms", { cache: "no-store" }).catch(() => null)
      const body = (await res?.json().catch(() => null)) as { firms?: { id: string; name: string; legalForm?: string | null; country?: string | null }[]; message?: string } | null
      if (!live) return
      if (!res?.ok || !body?.firms) {
        setWhy(body?.message ?? "Mynt didn't list the registered firms.")
        return setFirms([])
      }
      setFirms(body.firms.map((f) => ({ id: f.id, name: f.name, note: [f.legalForm?.replace(/_/g, " "), f.country?.toUpperCase()].filter(Boolean).join(" · ") || null })))
    })()
    return () => {
      live = false
    }
  }, [data.anyFirm, fetcher])
  const linked = new Set(data.entities.map((e) => e.entityId))
  const own = data.ownFirm
  const options: Option[] = [
    ...(own ? [{ value: own.entityId, label: `${own.name} (your firm)`, description: linked.has(own.entityId) ? "Already linked" : undefined, disabled: linked.has(own.entityId) }] : []),
    ...(firms ?? []).filter((f) => f.id !== own?.entityId).map((f) => ({ value: f.id, label: f.name, description: linked.has(f.id) ? "Already linked" : (f.note ?? undefined), disabled: linked.has(f.id) })),
  ]
  const name = (id: string) => (own?.entityId === id ? own.name : firms?.find((f) => f.id === id)?.name) ?? "The firm"
  return (
    <FormDrawer
      id="link-entity"
      title="Link entity"
      description="The workspace acts for this firm: its owners and admins keep the firm's document drive and secretarial calendar. Firms are added by Mynt's admins; you link your own."
      thing="Entity"
      done="linked"
      schema={linkSchema}
      defaultValues={{ entityId: own && !linked.has(own.entityId) && !data.anyFirm ? own.entityId : "" }}
      onSubmit={async (v) => {
        const out = await send(`/api/workspaces/${encodeURIComponent(workspaceId)}/entities`, { entity_id: v.entityId }, { fetcher, okWhen: (d) => Boolean(d.ok) })
        return out.ok ? { ...out, key: v.entityId, message: `${name(v.entityId)} is linked. ${out.message ?? ""}`.trim() } : { ...out, field: out.field ?? "entity_id" }
      }}
      fields={{ entity_id: "entityId" }}
      onAdded={onDone}
      onClose={onClose}
    >
      <PickerField name="entityId" label="Firm" description={data.anyFirm ? "Every firm registered with Mynt (Platform admin, Regulated firms)" : "The firm you're a member of"} options={options} loading={firms === null} unavailable={why && !options.length ? why : null} searchLabel="Search firms by name" />
    </FormDrawer>
  )
}

function UnlinkEntitySheet({ workspaceId, entity, onClose, onDone }: { workspaceId: string; entity: WorkspaceEntity; onClose: () => void; onDone: () => void }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [result, setResult] = useState<string | null>(null)
  return (
    <AdminSheet open id="unlink-entity" title={`Unlink ${entity.name}?`} description="The workspace stops acting for it: its owners and admins no longer keep its records through this workspace. Nothing is deleted, and the firm's own members still read them." onClose={onClose} error={error} result={result}>
      <div className="flex gap-2 pt-2">
        <Button
          variant="destructive"
          disabled={busy || Boolean(result)}
          onClick={async () => {
            setBusy(true)
            const res = await fetch(`/api/workspaces/${encodeURIComponent(workspaceId)}/entities`, { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ entity_id: entity.entityId }) }).catch(() => null)
            const body = (await res?.json().catch(() => null)) as { message?: string } | null
            setBusy(false)
            if (!res?.ok) return setError(body?.message ?? "Couldn't reach Mynt. Please try again.")
            setResult(body?.message ?? "Unlinked.")
            onDone()
          }}
          data-sheet-submit
        >
          Yes, unlink
        </Button>
        <Button variant="outline" onClick={onClose}>
          Close
        </Button>
      </div>
    </AdminSheet>
  )
}

// ---- the entity's page ----

export function EntityPageView({ overview, tab, onTab, backHref = "/settings?tab=entities" }: { overview: EntityOverview; tab: EntityTab; onTab: (t: EntityTab) => void; backHref?: string }) {
  const o = overview
  const base = `/api/entities/${encodeURIComponent(o.id)}`
  const fields: [string, React.ReactNode][] = [
    ["Legal form", o.legalForm?.replace(/_/g, " ") ?? "Not set"],
    ["Incorporated", o.incorporation ?? "Not set"],
    ["Identifiers", o.identifiers.length ? o.identifiers.join(", ") : "None recorded"],
    ["Status", o.status ?? NOT_MEASURED],
    ["Documents", o.drive ? `${countOf(o.drive.files)}${o.drive.expired ? `, ${o.drive.expired} expired` : ""}${o.drive.expiring ? `, ${o.drive.expiring} expiring soon` : ""}` : NOT_MEASURED],
    ["Secretarial", o.secretarial ? `${countOf(o.secretarial.overdue)} overdue, ${countOf(o.secretarial.due)} due` : NOT_MEASURED],
    ["Workspaces", o.workspaces.length ? o.workspaces.map((w) => w.name).join(", ") : "None you're in"],
    ["You", o.you.write ? "Keep its records (owner or admin of a linked workspace)" : o.you.read ? "Read its records" : "Read what's shared with sponsors"],
  ]
  return (
    <div className={`@container/main ${FILLS} gap-4`} data-entity-page={o.id}>
      <div>
        <Button asChild variant="ghost" size="sm">
          <Link href={backHref} data-back>
            <ArrowLeft />
            Entities
          </Link>
        </Button>
      </div>
      <section className="flex flex-col gap-3 rounded-xl border bg-card p-4" data-metadata-card>
        <div className="min-w-0">
          <h2 className="truncate text-lg font-semibold">{o.name}</h2>
          <p className="text-sm text-muted-foreground">A legal entity this workspace acts for. Its corporate records and secretarial obligations are here; its products' compliance stays with the products.</p>
        </div>
        <dl className="grid grid-cols-1 gap-x-6 gap-y-2 text-sm sm:grid-cols-2 lg:grid-cols-4">
          {fields.map(([label, value]) => (
            <div key={label} className="flex min-w-0 flex-col">
              <dt className="text-xs text-muted-foreground">{label}</dt>
              <dd className="truncate" title={typeof value === "string" ? value : undefined}>
                {value}
              </dd>
            </div>
          ))}
        </dl>
      </section>
      <TabList aria-label={`${o.name} tabs`}>
        {ENTITY_TABS.map((t) => (
          <Tab key={t} selected={tab === t} data-entity-tab={t} onClick={() => onTab(t)}>
            {ENTITY_TAB_LABELS[t]}
          </Tab>
        ))}
      </TabList>
      {tab === "documents" && <DriveBrowser base={`${base}/documents`} linkBase={`${base}/documents`} limits={o.limits} writable={o.you.write} entityName={o.name} obligationsUrl={o.you.read ? `${base}/secretarial` : undefined} />}
      {tab === "secretarial" && <SecretarialTab base={`${base}/secretarial`} docsBase={`${base}/documents`} members={o.members ?? []} />}
      {tab === "licences" && <LicencesTable overview={o} />}
      {tab === "members" && <MembersTable overview={o} />}
    </div>
  )
}

function LicencesTable({ overview }: { overview: EntityOverview }) {
  const list = overview.licences ?? []
  return (
    <div className={FILLS} data-tab-panel="licences">
      <p className="pb-3 text-xs text-muted-foreground">The licences the firm registered, as Mynt's admins reviewed them. What they cover for its products is under Licences in the sidebar; renewing one as a corporate event can go on the Secretarial calendar.</p>
      <div className={TABLE_AREA} data-table-scroll>
        <AdminTable
          head={["Licence", "Regulator", "Jurisdiction", "Number", "Status", "Valid to"]}
          cols={["w-[26%]", null, HIDE.wide, HIDE.wider, null, null]}
          unavailable={overview.licences ? null : "Mynt doesn't show this firm's licences to you."}
          empty="No licence registered."
          rows={list.map((l) => [l.licenceType ?? "Licence", l.regulator ?? NOT_MEASURED, l.jurisdiction ?? l.region ?? "Not set", l.registrationNumber ?? "Not set", l.status ?? NOT_MEASURED, l.validTo ? (dateOf(l.validTo) ?? l.validTo) : "No end date"])}
          rowKeys={list.map((l) => l.id)}
        />
      </div>
    </div>
  )
}

function MembersTable({ overview }: { overview: EntityOverview }) {
  const list = overview.members ?? []
  return (
    <div className={FILLS} data-tab-panel="members">
      <p className="pb-3 text-xs text-muted-foreground">People whose firm this is: they read its records. Mynt's admins add people to a firm.</p>
      <div className={TABLE_AREA} data-table-scroll>
        <AdminTable
          head={["Name", "Roles"]}
          cols={["w-[40%]", null]}
          unavailable={overview.members ? null : "Mynt doesn't show this firm's members to you."}
          empty="Nobody is a member of this firm yet."
          rows={list.map((m) => [m.name ?? "Not shown by Mynt", m.roles.map((r) => r.replace(/_/g, " ")).join(", ") || "None"])}
          rowKeys={list.map((m) => m.userId)}
        />
      </div>
    </div>
  )
}

// ---- the secretarial calendar ----

type CalendarLoaded = { kind: "loading" } | { kind: "error"; message: string } | { kind: "ready"; calendar: Secretarial; types: ObligationType[] }

export function useCalendar(base: string) {
  const [state, setState] = useState<CalendarLoaded>({ kind: "loading" })
  const [tick, setTick] = useState(0)
  useEffect(() => {
    let live = true
    ;(async () => {
      const res = await fetch(base, { cache: "no-store" }).catch(() => null)
      if (res?.status === 401) return window.location.assign("/api/auth/login")
      const body = (await res?.json().catch(() => null)) as { supported?: boolean; message?: string; calendar?: Secretarial; types?: ObligationType[] } | null
      if (!live) return
      if (!res?.ok || !body?.calendar) return setState({ kind: "error", message: body?.message ?? (body?.supported === false ? "This comes with Mynt's next update." : "Couldn't reach Mynt. Please try again.") })
      setState({ kind: "ready", calendar: body.calendar, types: body.types ?? [] })
    })()
    return () => {
      live = false
    }
  }, [base, tick])
  return { state, reload: useCallback(() => setTick((t) => t + 1), []) }
}

export const statusMark = (s: ObligationStatus) => (
  <span className={cn(s === "overdue" && "font-medium text-destructive", s === "due" && "text-amber-600 dark:text-amber-400", s === "not_applicable" && "text-muted-foreground")} data-status={s}>
    {OBLIGATION_STATUS_LABELS[s]}
  </span>
)

/** The calendar's table and its toolbar; read-only without `docsBase` (the platform admin's Secretarial tab). */
export function SecretarialTable({ calendar, types = [], onAction, onRow, cta }: { calendar: Secretarial; types?: ObligationType[]; onAction?: (kind: "done" | "change" | "na" | "applicable" | "retire", o: Obligation) => void; onRow: (o: Obligation) => void; cta?: (where: "cta" | "empty") => React.ReactNode }) {
  const [query, setQuery] = useState("")
  const [status, setStatus] = useState<string[]>([])
  const [type, setType] = useState<string[]>([])
  const [due, setDue] = useState<{ from: string; to: string }>({ from: "", to: "" })
  const rows = calendar.obligations.filter(
    (o) =>
      matches(query, o.title, o.authority, o.jurisdiction, o.responsible?.name) &&
      (!status.length || status.includes(o.status)) &&
      (!type.length || type.includes(o.typeId)) &&
      (!due.from || (o.nextDue && o.nextDue >= due.from && o.nextDue <= due.to)),
  )
  const { page, pages, shown, setPage } = usePaged(rows)
  const typeOptions = (types.length ? types.map((t) => ({ value: t.id, label: t.name })) : [...new Map(calendar.obligations.map((o) => [o.typeId, o.typeName]))].map(([value, label]) => ({ value, label })))
  const write = Boolean(onAction) && calendar.write
  return (
    <AdminList
      id="secretarial"
      search={query}
      onSearch={setQuery}
      searchLabel="Search obligations by name, authority or who's responsible"
      importable={false}
      facets={[
        { id: "status", label: "Status", options: OBLIGATION_STATUSES.map((s) => ({ value: s, label: OBLIGATION_STATUS_LABELS[s] })), selected: status, onChange: setStatus },
        { id: "type", label: "Type", options: typeOptions, selected: type, onChange: setType },
      ]}
      onClearFilters={() => (setStatus([]), setType([]), setDue({ from: "", to: "" }))}
      dates={<DateRangeFilter label="Next due" from={due.from} to={due.to} future onChange={(from, to) => setDue({ from, to })} />}
      cta={cta?.("cta")}
      page={page}
      pages={pages}
      total={rows.length}
      onPage={setPage}
    >
      <AdminTable
        head={["Obligation", "Authority", "How often", "Next due", "Status", "Responsible", "Last done", "Evidence", ACTIONS]}
        cols={["w-[24%]", HIDE.wide, HIDE.wider, null, null, HIDE.wide, HIDE.widest, HIDE.wider, null]}
        rowKeys={shown.map((o) => o.id)}
        onRow={(i) => onRow(shown[i])}
        empty={
          calendar.obligations.length
            ? NO_RESULTS
            : cta
              ? { title: "Add your first obligation", body: "The firm's corporate housekeeping (annual returns, board meetings, filings) goes on this calendar, each with when it falls due.", action: cta("empty") }
              : "Nothing on the calendar yet."
        }
        rows={shown.map((o) => [
          o.title,
          o.authority ?? "Not filled in",
          FREQUENCY_LABELS[o.frequency],
          o.nextDue ? (dateOf(o.nextDue) ?? o.nextDue) : "Not set",
          statusMark(o.status),
          o.responsible?.name ?? "Nobody named",
          o.lastDone?.doneOn ? (dateOf(o.lastDone.doneOn) ?? o.lastDone.doneOn) : "Never",
          o.evidence.length ? <Clip key="e" text={o.evidence.map((e) => e.name).join(", ")}>{`${o.evidence.length} document${o.evidence.length === 1 ? "" : "s"}`}</Clip> : "None",
          <RowActions
            key="a"
            name={o.title}
            actions={[
              { label: "View details", onSelect: () => onRow(o) },
              write && o.status !== "not_applicable" && { label: "Mark done", onSelect: () => onAction!("done", o) },
              write && { label: "Change", onSelect: () => onAction!("change", o) },
              write && o.status !== "not_applicable" && { label: "Mark not applicable", onSelect: () => onAction!("na", o) },
              write && o.status === "not_applicable" && { label: "Mark applicable", onSelect: () => onAction!("applicable", o) },
              write && { label: "Remove from calendar", destructive: true, onSelect: () => onAction!("retire", o) },
            ]}
          />,
        ])}
      />
    </AdminList>
  )
}

export const secretarialKpis = (c: Secretarial): Kpi[] => OBLIGATION_STATUSES.map((s) => kpi(s, OBLIGATION_STATUS_LABELS[s], c.totals[s]))

export function ObligationPeek({ obligation, docsLink, onClose }: { obligation: Obligation | null; docsLink?: (fileId: string) => string; onClose: () => void }) {
  if (!obligation) return null
  const o = obligation
  return (
    <AdminPeek
      open
      id="obligation"
      title={o.title}
      status={`${OBLIGATION_STATUS_LABELS[o.status]} · next due ${o.nextDue ? dateOf(o.nextDue) : "not set"}`}
      facts={[
        ["Type", o.typeName],
        ["Authority", o.authority ?? "Not filled in"],
        ["Jurisdiction", o.jurisdiction ?? "Not filled in"],
        ["How often", FREQUENCY_LABELS[o.frequency]],
        ["Responsible", o.responsible?.name ?? "Nobody named"],
        ["Last done", o.lastDone?.doneOn ? `${dateOf(o.lastDone.doneOn)}${o.lastDone.by ? ` by ${o.lastDone.by}` : ""}` : "Never"],
      ]}
      notes={[
        ["When it falls due", o.dueRule],
        ["Notes", o.notes],
        ["Last done: note", o.lastDone?.note],
      ]}
      onClose={onClose}
    >
      <section className="flex flex-col gap-1" data-evidence>
        <h3 className="text-xs font-medium text-muted-foreground">Evidence</h3>
        {o.evidence.length ? (
          <ul className="flex flex-col gap-1 text-sm">
            {o.evidence.map((e) => (
              <li key={e.fileId}>
                {docsLink && !e.deleted ? (
                  <a className="underline" href={docsLink(e.fileId)} target="_blank" rel="noopener noreferrer">
                    {e.name}
                  </a>
                ) : (
                  <span className={cn(e.deleted && "text-muted-foreground line-through")}>{e.name}</span>
                )}
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">No documents yet.</p>
        )}
      </section>
    </AdminPeek>
  )
}

export function SecretarialTab({ base, docsBase, members }: { base: string; docsBase: string; members: { userId: string; name: string | null }[] }) {
  const { state, reload } = useCalendar(base)
  const [peek, setPeek] = useState<Obligation | null>(null)
  const [sheet, setSheet] = useState<{ kind: "add" } | { kind: "done" | "change" | "na" | "applicable" | "retire"; o: Obligation } | null>(null)
  if (state.kind === "loading") return <Skeleton className="h-64 w-full" data-loading />
  if (state.kind === "error")
    return (
      <p role="alert" className="py-6 text-sm text-muted-foreground">
        {`Not available. ${state.message}`}
      </p>
    )
  const c = state.calendar
  return (
    <div className={`${FILLS} gap-4`} data-tab-panel="secretarial">
      <section className="flex flex-col gap-2" aria-label="Key figures">
        <KpiRow kpis={secretarialKpis(c)} />
        <p className="text-xs text-muted-foreground">The firm's corporate housekeeping, apart from its products' compliance. Overdue obligations show in the workspace's attention list; they never block a product's or an app's promotion.</p>
      </section>
      <SecretarialTable
        calendar={c}
        types={state.types}
        onRow={setPeek}
        onAction={(kind, o) => setSheet({ kind, o })}
        cta={
          c.write
            ? (where) => (
                <Button onClick={() => setSheet({ kind: "add" })} data-add-obligation={where === "cta" ? "" : undefined} data-empty-cta={where === "empty" ? "" : undefined}>
                  <CalendarPlus />
                  Add obligation
                </Button>
              )
            : undefined
        }
      />
      <ObligationPeek obligation={peek} docsLink={(id) => `${docsBase}/${encodeURIComponent(id)}/link?view=1`} onClose={() => setPeek(null)} />
      {sheet && <ObligationSheet sheet={sheet} base={base} docsBase={docsBase} types={state.types} members={members} onClose={() => setSheet(null)} onDone={reload} />}
    </div>
  )
}

/** Add obligation, Change, Mark done (with evidence from the entity's drive), Mark (not) applicable, Remove. */
export function ObligationSheet({
  sheet,
  base,
  docsBase,
  types,
  members,
  onClose,
  onDone,
  fetcher,
}: {
  sheet: { kind: "add" } | { kind: "done" | "change" | "na" | "applicable" | "retire"; o: Obligation }
  base: string
  docsBase: string
  types: ObligationType[]
  members: { userId: string; name: string | null }[]
  onClose: () => void
  onDone: () => void
  fetcher?: typeof fetch
}) {
  const act = useAdminAction(fetcher)
  const o = sheet.kind === "add" ? null : sheet.o
  const [typeId, setTypeId] = useState(types[0]?.id ?? "")
  const type = types.find((t) => t.id === typeId)
  const [title, setTitle] = useState(o?.title ?? "")
  const [authority, setAuthority] = useState(o?.authority ?? "")
  const [jurisdiction, setJurisdiction] = useState(o?.jurisdiction ?? "")
  const [frequency, setFrequency] = useState<Frequency | "">(o?.frequency ?? "")
  const [dueRule, setDueRule] = useState(o?.dueRule ?? "")
  const [nextDue, setNextDue] = useState(o?.nextDue ?? "")
  const [responsible, setResponsible] = useState(o?.responsible?.userId ?? "")
  const [notes, setNotes] = useState(o?.notes ?? "")
  const [doneOn, setDoneOn] = useState(new Date().toISOString().slice(0, 10))
  const [note, setNote] = useState("")
  const [find, setFind] = useState("")
  const [found, setFound] = useState<{ id: string; name: string; path: string | null }[]>([])
  const [evidence, setEvidence] = useState<{ id: string; name: string }[]>([])
  useEffect(() => {
    if (sheet.kind !== "done") return
    const t = setTimeout(async () => {
      const res = await fetch(`${docsBase}?q=${encodeURIComponent(find.trim() || ".")}`, { cache: "no-store" }).catch(() => null)
      const body = (await res?.json().catch(() => null)) as { listing?: { files?: { id: string; name: string; path: string | null }[] } } | null
      setFound(body?.listing?.files ?? [])
    }, 300)
    return () => clearTimeout(t)
  }, [find, docsBase, sheet.kind])
  const post = async (body: Record<string, unknown>) => {
    const r = await act.run(base, body)
    if (r && (r as { ok?: unknown }).ok) onDone()
  }
  const buttons = (label: string, disabled: boolean, onClick: () => void, destructive = false) => (
    <div className="flex gap-2 pt-2">
      <Button variant={destructive ? "destructive" : "default"} disabled={disabled || act.busy || Boolean(act.result)} onClick={onClick} data-sheet-submit>
        {label}
      </Button>
      <Button variant="outline" onClick={onClose}>
        Close
      </Button>
    </div>
  )
  const factsFields = (
    <>
      <Field label="Authority" hint={type?.authorityHint || "Who it's owed to, in your advisers' words"}>
        <Input value={authority} onChange={(e) => setAuthority(e.target.value)} maxLength={200} aria-label="Authority" />
      </Field>
      <Field label="Jurisdiction" hint="e.g. the state of incorporation">
        <Input value={jurisdiction} onChange={(e) => setJurisdiction(e.target.value)} maxLength={100} aria-label="Jurisdiction" />
      </Field>
      <Field label="How often">
        <select className={fieldClass} value={frequency || type?.frequency || ""} onChange={(e) => setFrequency(e.target.value as Frequency)} data-field="frequency">
          {FREQUENCIES.map((f) => (
            <option key={f} value={f}>
              {FREQUENCY_LABELS[f]}
            </option>
          ))}
        </select>
      </Field>
      <Field label="When it falls due" hint="The due-date rule, in the entity's own words">
        <Input value={dueRule} onChange={(e) => setDueRule(e.target.value)} maxLength={500} aria-label="When it falls due" />
      </Field>
      <Field label="Next due date">
        <input type="date" className={fieldClass} value={nextDue} onChange={(e) => setNextDue(e.target.value)} data-field="next_due" />
      </Field>
      <Field label="Responsible">
        <select className={fieldClass} value={responsible} onChange={(e) => setResponsible(e.target.value)} data-field="responsible_user_id">
          <option value="">Nobody named</option>
          {members.map((m) => (
            <option key={m.userId} value={m.userId}>
              {m.name ?? m.userId}
            </option>
          ))}
        </select>
      </Field>
      <Field label="Notes">
        <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} maxLength={2000} rows={3} aria-label="Notes" />
      </Field>
    </>
  )
  switch (sheet.kind) {
    case "add":
      return <AddObligationDrawer base={base} types={types} members={members} onClose={onClose} onDone={onDone} fetcher={fetcher} />
    case "change":
      return (
        <AdminSheet open id="change-obligation" title={`Change ${o!.title}`} description="Its facts as the entity knows them. Empty fields clear." onClose={onClose} error={act.error} result={act.result}>
          <Field label="Title">
            <Input value={title} onChange={(e) => setTitle(e.target.value)} maxLength={200} aria-label="Title" />
          </Field>
          {factsFields}
          {buttons("Save", title.trim().length < 3, () =>
            void post({
              action: "update",
              obligation_id: o!.id,
              title: title.trim(),
              authority: authority.trim() || null,
              jurisdiction: jurisdiction.trim() || null,
              ...(frequency ? { frequency } : {}),
              due_rule: dueRule.trim() || null,
              next_due: nextDue || null,
              responsible_user_id: responsible || null,
              notes: notes.trim() || null,
            }),
          )}
        </AdminSheet>
      )
    case "done":
      return (
        <AdminSheet open id="mark-done" title={`Mark done: ${o!.title}`} description="When it was done and the evidence, from this entity's documents. The next due date moves on by how often it recurs." onClose={onClose} error={act.error} result={act.result}>
          <Field label="Done on">
            <input type="date" className={fieldClass} value={doneOn} max={new Date().toISOString().slice(0, 10)} onChange={(e) => setDoneOn(e.target.value)} data-field="done_on" />
          </Field>
          <Field label="Evidence" hint="Search the entity's documents and pick up to 20">
            <Input value={find} onChange={(e) => setFind(e.target.value)} placeholder="Search documents by name" aria-label="Search documents for evidence" />
          </Field>
          <ul className="flex max-h-48 flex-col gap-1 overflow-y-auto rounded-md border p-2 text-sm" data-evidence-picker>
            {found.length ? (
              found.map((f) => (
                <li key={f.id}>
                  <label className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={evidence.some((e) => e.id === f.id)}
                      onChange={(e) => setEvidence((ev) => (e.target.checked ? [...ev, { id: f.id, name: f.name }].slice(0, 20) : ev.filter((x) => x.id !== f.id)))}
                    />
                    <span className="truncate">{f.name}</span>
                    {f.path && <span className="truncate text-xs text-muted-foreground">{f.path}</span>}
                  </label>
                </li>
              ))
            ) : (
              <li className="text-muted-foreground">No document found. Upload it under Documents first.</li>
            )}
          </ul>
          <Field label="Note">
            <Textarea value={note} onChange={(e) => setNote(e.target.value)} maxLength={2000} rows={3} aria-label="Note" />
          </Field>
          {buttons("Mark done", !doneOn, () => void post({ action: "done", obligation_id: o!.id, done_on: doneOn, evidence_file_ids: evidence.map((e) => e.id), ...(note.trim() ? { note: note.trim() } : {}) }))}
        </AdminSheet>
      )
    case "na":
    case "applicable":
      return (
        <AdminSheet open id="obligation-applicable" title={sheet.kind === "na" ? `Mark ${o!.title} not applicable?` : `Mark ${o!.title} applicable?`} description={sheet.kind === "na" ? "It stays on the calendar, with nothing due." : "It counts again, from its next due date."} onClose={onClose} error={act.error} result={act.result}>
          {buttons(sheet.kind === "na" ? "Mark not applicable" : "Mark applicable", false, () => void post({ action: "update", obligation_id: o!.id, not_applicable: sheet.kind === "na" }))}
        </AdminSheet>
      )
    case "retire":
      return (
        <AdminSheet open id="retire-obligation" title={`Remove ${o!.title} from the calendar?`} description="It leaves the calendar; its history stays in the entity's audit trail." onClose={onClose} error={act.error} result={act.result}>
          {buttons("Yes, remove it", false, () => void post({ action: "update", obligation_id: o!.id, retire: true }), true)}
        </AdminSheet>
      )
  }
}

const optionalText = (max: number) => z.string().trim().max(max, `${max} characters at most.`)
const obligationSchema = z.object({
  typeId: z.string().min(1, "Choose the obligation's type."),
  title: z.string().trim().refine((t) => t === "" || t.length >= 3, "A title is 3 characters or more (or leave it empty).").pipe(z.string().max(200)),
  authority: optionalText(200),
  jurisdiction: optionalText(100),
  frequency: z.string(),
  dueRule: optionalText(500),
  nextDue: z.string(),
  responsible: z.string(),
  notes: optionalText(2000),
})

/** Add obligation: a type from Mynt's catalogue, then the facts from the firm's own advisers. "Add another" for a
 * calendar entered in one sitting. */
export function AddObligationDrawer({ base, types, members, onClose, onDone, fetcher }: { base: string; types: ObligationType[]; members: { userId: string; name: string | null }[]; onClose: () => void; onDone: () => void; fetcher?: typeof fetch }) {
  return (
    <FormDrawer
      id="add-obligation"
      title="Add obligation"
      description="From Mynt's catalogue of obligation types. Mynt states no law: fill in the authority, jurisdiction, due-date rule and dates from your own advisers."
      thing="Obligation"
      schema={obligationSchema}
      defaultValues={{ typeId: types[0]?.id ?? "", title: "", authority: "", jurisdiction: "", frequency: "", dueRule: "", nextDue: "", responsible: "", notes: "" }}
      addAnother
      fields={{ type_id: "typeId", due_rule: "dueRule", next_due: "nextDue", responsible_user_id: "responsible" }}
      onSubmit={async (v) => {
        const out = await send(
          base,
          {
            action: "add",
            type_id: v.typeId,
            ...(v.title ? { title: v.title } : {}),
            ...(v.authority ? { authority: v.authority } : {}),
            ...(v.jurisdiction ? { jurisdiction: v.jurisdiction } : {}),
            ...(v.frequency ? { frequency: v.frequency } : {}),
            ...(v.dueRule ? { due_rule: v.dueRule } : {}),
            ...(v.nextDue ? { next_due: v.nextDue } : {}),
            ...(v.responsible ? { responsible_user_id: v.responsible } : {}),
            ...(v.notes ? { notes: v.notes } : {}),
          },
          { fetcher, okWhen: (d) => Boolean(d.ok) },
        )
        const id = out.data?.obligation_id ?? (out.data?.obligation as { id?: unknown } | undefined)?.id
        return out.ok && !out.key && typeof id === "string" ? { ...out, key: id } : out
      }}
      onAdded={onDone}
      onClose={onClose}
    >
      {(form) => {
        const type = types.find((t) => t.id === form.watch("typeId"))
        return (
          <>
            <SelectField name="typeId" label="Type" description={type?.description} options={types.map((t) => ({ value: t.id, label: t.name }))} />
            <TextField name="title" label="Title" optional description="Leave empty to use the type's name" maxLength={200} />
            <TextField name="authority" label="Authority" optional description={type?.authorityHint || "Who it's owed to, in your advisers' words"} maxLength={200} />
            <TextField name="jurisdiction" label="Jurisdiction" optional description="For example, the state of incorporation" maxLength={100} />
            <SelectField name="frequency" label="How often" optional none={type ? `As the type says (${FREQUENCY_LABELS[type.frequency as Frequency] ?? type.frequency})` : "As the type says"} options={FREQUENCIES.map((f) => ({ value: f, label: FREQUENCY_LABELS[f] }))} />
            <TextField name="dueRule" label="When it falls due" optional description="The due-date rule, in the entity's own words" maxLength={500} />
            <TextField name="nextDue" label="Next due date" optional type="date" />
            <SelectField name="responsible" label="Responsible" optional none="Nobody named" options={members.map((m) => ({ value: m.userId, label: m.name ?? m.userId }))} />
            <TextareaField name="notes" label="Notes" optional maxLength={2000} />
          </>
        )
      }}
    </FormDrawer>
  )
}
