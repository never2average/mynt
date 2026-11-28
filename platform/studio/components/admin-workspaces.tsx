"use client"

// Admin → Workspaces: every workspace on Mynt (list_all_workspaces), whichever one the sidebar has picked. A row shows
// its name, owner, status and counts (the counts and the date give way on a narrow page); a click on it, or Open in
// its actions menu, shows the workspace (admin_get_workspace): its metadata card with Invite member, then Members (its
// members and open invitations, each with Change role and Remove from workspace or Withdraw invitation in its actions
// menu: components/admin-members.tsx, the same rules and identity-provider organization its owners' changes go
// through), Apps (read-only: the platform admin has no app pages) and Activity, each a table. Renaming, archiving and relinking a workspace stay its owners'. Server-renderable.
import { useCallback, useMemo, useState } from "react"
import { UserPlus } from "lucide-react"

import { InviteWorkspaceMemberSheet, WorkspaceMembersTable } from "@/components/admin-members"
import { ACTIONS, AdminDetail, AdminList, AdminNotReady, AdminTable, Clip, HIDE, RowActions, useAdminData } from "@/components/admin-kit"
import { downloadCsv } from "@/components/licences-view"
import { matches, usePaged } from "@/components/list-layout"
import { StageMark, StatusDot } from "@/components/promotion-view"
import { Button } from "@/components/ui/button"
import { csvOf, dateOf, whenOf, words, type AdminWorkspace, type WorkspaceDetail } from "@/lib/admin"
import type { Stage } from "@/lib/workspaces"

const STATUS_OPTIONS = [
  { value: "active", label: "Active" },
  { value: "archived", label: "Archived" },
  { value: "frozen", label: "Frozen" },
]
const KIND_OPTIONS = [
  { value: "team", label: "Team" },
  { value: "personal", label: "Personal" },
]

export function WorkspaceStatus({ status }: { status: string }) {
  if (status === "frozen") return <StatusDot tone="red" label="Frozen (organization missing)" data-status={status} />
  if (status === "archived") return <StatusDot tone="gray" label="Archived" data-status={status} />
  return <StatusDot tone="green" label="Active" data-status={status} />
}

export const WORKSPACES_HEAD = ["Workspace", "Owner", "Members", "Apps", "Status", "Created", ACTIONS] as const
// Members, Apps and Created give way on a narrow page; they are on the workspace's page.
const WORKSPACES_COLS = ["w-[28%]", null, `w-24 ${HIDE.wider}`, `w-20 ${HIDE.wider}`, null, `w-28 ${HIDE.widest}`, null] as const

const ownerOf = (w: AdminWorkspace) => w.owner?.email ?? w.owner?.name ?? "—"

export function WorkspacesListView({ workspaces, total, onOpen }: { workspaces: AdminWorkspace[]; total: number; onOpen: (id: string) => void }) {
  const [query, setQuery] = useState("")
  const [status, setStatus] = useState<string[]>([])
  const [kind, setKind] = useState<string[]>([])
  const shown = useMemo(
    () =>
      workspaces.filter(
        (w) => matches(query, w.name, w.owner?.email, w.owner?.name, w.id) && (!status.length || status.includes(w.status)) && (!kind.length || kind.includes(w.personal ? "personal" : "team")),
      ),
    [workspaces, query, status, kind],
  )
  const { page, pages, shown: onPage, setPage } = usePaged(shown)
  const exportCsv = () =>
    downloadCsv("workspaces.csv", csvOf(["Name", "Owner", "Members", "Apps", "Status", "Created", "Id"], shown.map((w) => [w.name, ownerOf(w), w.members, w.apps, w.status, dateOf(w.createdAt), w.id])))
  return (
    <AdminList
      id="workspaces"
      search={query}
      onSearch={(q) => {
        setQuery(q)
        setPage(1)
      }}
      searchLabel="Search workspaces by name, owner or id"
      facets={[
        { id: "status", label: "Status", options: STATUS_OPTIONS, selected: status, onChange: (v) => (setStatus(v), setPage(1)) },
        { id: "kind", label: "Kind", options: KIND_OPTIONS, selected: kind, onChange: (v) => (setKind(v), setPage(1)) },
      ]}
      onClearFilters={() => (setStatus([]), setKind([]))}
      onExport={exportCsv}
      exportDisabled={!shown.length}
      note={total > workspaces.length ? `The newest ${workspaces.length} of ${total} workspaces are loaded.` : null}
      page={page}
      pages={pages}
      total={shown.length}
      onPage={setPage}
    >
      <AdminTable
        head={WORKSPACES_HEAD}
        cols={WORKSPACES_COLS}
        rowKeys={onPage.map((w) => w.id)}
        onRow={(i) => onOpen(onPage[i].id)}
        rows={onPage.map((w) => [
          <Clip key="n" text={w.personal ? `${w.name} (personal)` : w.name}>
            {w.name}
            {w.personal && <span className="ml-2 text-xs font-normal text-muted-foreground">Personal</span>}
          </Clip>,
          ownerOf(w),
          String(w.members),
          String(w.apps),
          <WorkspaceStatus key="s" status={w.status} />,
          dateOf(w.createdAt),
          <RowActions key="o" name={w.name} actions={[{ label: "Open", onSelect: () => onOpen(w.id), attrs: { "data-open-workspace": w.id } }]} />,
        ])}
        empty={workspaces.length ? "No workspaces match these filters." : "No workspaces yet."}
      />
    </AdminList>
  )
}

type DetailTab = "members" | "apps" | "activity"
const DETAIL_TABS: { id: DetailTab; label: string }[] = [
  { id: "members", label: "Members" },
  { id: "apps", label: "Apps" },
  { id: "activity", label: "Activity" },
]

export function WorkspaceDetailView({ detail, onBack, onChanged = () => undefined, initialTab = "members", sheetOpen = false }: { detail: WorkspaceDetail; onBack: () => void; onChanged?: () => void; initialTab?: DetailTab; sheetOpen?: boolean }) {
  const [tab, setTab] = useState<DetailTab>(initialTab)
  const [inviting, setInviting] = useState(sheetOpen)
  const [dirty, setDirty] = useState(false)
  const w = detail.workspace
  return (
    <>
    <AdminDetail
      backLabel="Back to workspaces"
      onBack={onBack}
      title={w.name}
      subtitle={w.personal ? "Personal workspace" : "Team workspace"}
      fields={[
        ["Owner", ownerOf(w)],
        ["Status", <WorkspaceStatus key="s" status={w.status} />],
        ["Members", String(w.members)],
        ["Apps", String(w.apps)],
        ["Created", dateOf(w.createdAt)],
        ["Id", <code key="i" className="text-xs">{w.id}</code>],
      ]}
      actions={
        <Button size="sm" onClick={() => setInviting(true)} data-invite-workspace-member>
          <UserPlus />
          Invite member
        </Button>
      }
      tabs={DETAIL_TABS}
      tab={tab}
      onTab={setTab}
    >
      {tab === "members" && <WorkspaceMembersTable detail={detail} onChanged={onChanged} />}
      {tab === "apps" && (
        <AdminTable
          head={["App", "Stage", "Status", "Latest build"]}
          cols={["w-[34%]", null, null, null]}
          rowKeys={detail.apps.map((a) => a.id)}
          rows={detail.apps.map((a) => [
            a.name,
            <StageMark key="s" stage={a.stage as Stage} />,
            words(a.status),
            a.latestBuild ? `${words(a.latestBuild.status)} · ${dateOf(a.latestBuild.createdAt)}` : "No builds",
          ])}
          empty="No apps in this workspace."
        />
      )}
      {tab === "activity" && (
        <AdminTable head={["When", "Action", "By", "About"]} cols={["w-40", null, null, null]} rowKeys={detail.activity.map((e) => e.id)} rows={detail.activity.map((e) => [whenOf(e.createdAt), words(e.action), e.actor ?? "Mynt", <Clip key="t" text={e.target} className="font-mono text-xs" />])} empty="No activity yet." />
      )}
    </AdminDetail>
      <InviteWorkspaceMemberSheet
        workspace={w}
        open={inviting}
        onClose={() => {
          setInviting(false)
          if (dirty) {
            setDirty(false)
            onChanged()
          }
        }}
        onDone={() => setDirty(true)}
      />
    </>
  )
}

export function WorkspacesTab({ id, onOpen, onBack }: { id: string | null; onOpen: (id: string) => void; onBack: () => void }) {
  const pickList = useCallback((b: Record<string, unknown>) => (Array.isArray(b.workspaces) ? { rows: b.workspaces as AdminWorkspace[], total: Number(b.total ?? b.workspaces.length) } : undefined), [])
  const pickOne = useCallback((b: Record<string, unknown>) => (b.detail as WorkspaceDetail | undefined) ?? undefined, [])
  const list = useAdminData(id ? null : "/api/admin/workspaces", pickList)
  const one = useAdminData(id ? `/api/admin/workspaces/${encodeURIComponent(id)}` : null, pickOne)
  if (id) return one.state.kind === "ready" ? <WorkspaceDetailView detail={one.state.data} onBack={onBack} onChanged={one.reload} /> : <AdminNotReady state={one.state} what="This workspace" />
  return list.state.kind === "ready" ? <WorkspacesListView workspaces={list.state.data.rows} total={list.state.data.total} onOpen={onOpen} /> : <AdminNotReady state={list.state} what="Workspaces" />
}
