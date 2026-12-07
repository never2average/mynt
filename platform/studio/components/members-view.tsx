"use client"

// The Workspace page's Members and Invitations tabs: the workspace's members and its pending
// invites. Members starts with its key figures (counted from the members Mynt listed); each tab
// then has one toolbar row (search, one Filters popover with Role, Export CSV, Invite member) over a paged table. Owners
// and admins invite by email with a role, change roles, remove members and withdraw invites;
// everyone else sees the members only, with Invite member disabled (Mynt shows pending invites
// only to owners and admins). Server-renderable, so the tests check the role gating without a
// browser. Mynt checks every change again.
import { useMemo, useState } from "react"
import { ChevronDown, Download, Mail, Trash2, UserPlus } from "lucide-react"

import { KpiRow } from "@/components/charts"
import { Panel } from "@/components/dashboard-panels"
import { FiltersPopover } from "@/components/filter-controls"
import { EmptyState } from "@/components/admin-kit"
import { InviteMemberDrawer } from "@/components/invite-member-drawer"
import { ListLayout, matches, usePaged } from "@/components/list-layout"
import { downloadCsv } from "@/components/licences-view"
import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { DropdownMenu, DropdownMenuContent, DropdownMenuRadioGroup, DropdownMenuRadioItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table"
import { toCsv } from "@/lib/compliance"
import type { Kpi } from "@/lib/dashboard-visual"
import { ASSIGNABLE_ROLES, ROLES, type AssignableRole, type Invite, type Member, type Role, type Workspace } from "@/lib/workspaces"

export type MembersData = {
  supported: boolean
  canManage: boolean
  members: Member[]
  invites: Invite[]
  manageUrl?: string | null
  message?: string
}

export type MembersActions = {
  invite(email: string, role: AssignableRole): Promise<string | null>
  changeRole(userId: string, role: AssignableRole): Promise<string | null>
  remove(userId: string): Promise<string | null>
  revoke(inviteId: string): Promise<string | null>
}

export { dateOf } from "@/lib/format-date"
import { dateOf } from "@/lib/format-date"

const roleName = (r: string) => r.charAt(0).toUpperCase() + r.slice(1)
const ROLE_OPTIONS = ROLES.map((r) => ({ value: r, label: roleName(r) }))
const ASSIGNABLE_OPTIONS = ASSIGNABLE_ROLES.map((r) => ({ value: r, label: roleName(r) }))

/** A compact role picker: a labelled button showing the role, opening the roles that can be given. */
export function RoleSelect({ value, onChange, label, disabled = false }: { value: AssignableRole; onChange: (role: AssignableRole) => void; label: string; disabled?: boolean }) {
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button type="button" variant="outline" size="sm" aria-label={label} disabled={disabled} data-role-select>
          {roleName(value)}
          <ChevronDown className="text-muted-foreground" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="min-w-36" data-role-menu>
        <DropdownMenuRadioGroup value={value} onValueChange={(v) => onChange(v as AssignableRole)}>
          {ASSIGNABLE_ROLES.map((r) => (
            <DropdownMenuRadioItem key={r} value={r} data-role-option={r}>
              {roleName(r)}
            </DropdownMenuRadioItem>
          ))}
        </DropdownMenuRadioGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  )
}

const ROLE_HELP: Record<AssignableRole, string> = {
  admin: "Manages the workspace's members and apps",
  member: "Builds the workspace's apps",
}
export const INVITE_ROLE_OPTIONS = ASSIGNABLE_ROLES.map((r) => ({ value: r, label: roleName(r), description: ROLE_HELP[r] }))

/** Invite member: the tab's call to action, and the shared Invite member drawer it opens (components/invite-member-drawer.tsx,
 * the same as the platform admin's). Owners and admins only (disabled for everyone else). */
export function InviteMember({ workspace, onInvite, disabled = false }: { workspace?: Workspace; onInvite: MembersActions["invite"]; disabled?: boolean }) {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button onClick={() => setOpen(true)} disabled={disabled} title={disabled ? "Only the workspace's owners and admins invite members" : undefined} data-invite-member>
        <UserPlus />
        Invite member
      </Button>
      {!disabled && open && (
        <InviteMemberDrawer
          description={`Invites someone to ${workspace?.name ?? "this workspace"}: they can sign in to Mynt and accept the invitation, which then shows under Invitations until they do.`}
          roles={{ mode: "one", options: INVITE_ROLE_OPTIONS, initial: "member", label: "Role in this workspace" }}
          send={async (email, [role]) => {
            const failed = await onInvite(email, role as AssignableRole)
            return failed ? { ok: false, message: failed } : { ok: true }
          }}
          onClose={() => setOpen(false)}
        />
      )}
    </>
  )
}

function NotSupported({ data }: { data: MembersData }) {
  return (
    <p className="rounded-lg border border-dashed px-6 py-10 text-center text-sm text-muted-foreground" data-empty="not-available">
      {data.message ?? "Workspace members come with Mynt's next update."}
    </p>
  )
}

const countKpi = (key: string, label: string, value: number, note = ""): Kpi => ({ key, label, value, unit: "count", delta: null, spark: null, note })

/** The Members tab's key figures, counted from the members Mynt listed. Developers are the members with the Member role. */
export function memberKpis(members: Member[]): Kpi[] {
  const count = (r: Role) => members.filter((m) => m.role === r).length
  return [
    countKpi("members", "Members", members.length),
    countKpi("owners", "Owners", count("owner")),
    countKpi("admins", "Admins", count("admin")),
    countKpi("developers", "Developers", count("member"), "Member role"),
  ]
}

function ExportCsv({ onClick, disabled }: { onClick: () => void; disabled: boolean }) {
  return (
    <Button variant="outline" onClick={onClick} disabled={disabled}>
      <Download />
      Export CSV
    </Button>
  )
}

export function MembersTab({ workspace, data, actions }: { workspace: Workspace; data: MembersData; actions: MembersActions }) {
  const [query, setQuery] = useState("")
  const [role, setRole] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const rows = useMemo(() => data.members.filter((m) => (!role.length || role.includes(m.role)) && matches(query, m.name, m.email, m.role)), [data.members, query, role])
  const { page, pages, shown, setPage } = usePaged(rows)
  if (!data.supported) return <NotSupported data={data} />

  const run = async (act: () => Promise<string | null>) => {
    if (busy) return
    setBusy(true)
    setError(await act())
    setBusy(false)
  }
  const exportCsv = () =>
    downloadCsv(`${workspace.name}-members.csv`, toCsv(["Name", "Email", "Role", "Joined"], rows.map((m) => [m.name, m.email, m.role, m.joinedAt?.slice(0, 10) ?? null])))

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4 lg:gap-5" data-tab-panel="members">
      <Panel id="member-kpis">
        <section className="flex flex-col gap-3" data-section="kpis" aria-label="Key figures">
          <KpiRow kpis={memberKpis(data.members)} />
        </section>
      </Panel>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <ListLayout
        search={query}
        onSearch={setQuery}
        searchLabel="Search members by name, email or role"
        actions={
          <>
            <FiltersPopover facets={[{ id: "role", label: "Role", options: ROLE_OPTIONS, selected: role, onChange: setRole }]} onClear={() => setRole([])} />
            <ExportCsv onClick={exportCsv} disabled={!rows.length} />
          </>
        }
        cta={<InviteMember workspace={workspace} onInvite={actions.invite} disabled={!data.canManage} />}
        page={page}
        pages={pages}
        total={rows.length}
        onPage={setPage}
      >
        <Table>
          <TableHeader className="sticky top-0 bg-card">
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead>Email</TableHead>
              <TableHead>Role</TableHead>
              <TableHead>Joined</TableHead>
              {data.canManage && <TableHead className="text-right">Actions</TableHead>}
            </TableRow>
          </TableHeader>
          <TableBody>
            {shown.length ? (
              shown.map((m) => (
                <TableRow key={m.userId} data-member-row={m.userId}>
                  <TableCell className="font-medium">{m.name ?? "No name given"}</TableCell>
                  <TableCell>{m.email ?? "No email given"}</TableCell>
                  <TableCell>
                    {data.canManage && m.role !== "owner" ? (
                      <RoleSelect
                        value={m.role}
                        label={`Role for ${m.email ?? m.name ?? m.userId}`}
                        disabled={busy}
                        onChange={(r) => {
                          if (r !== m.role) void run(() => actions.changeRole(m.userId, r))
                        }}
                      />
                    ) : (
                      <Badge variant="outline">{roleName(m.role)}</Badge>
                    )}
                  </TableCell>
                  <TableCell className="text-muted-foreground">{dateOf(m.joinedAt) ?? "Not recorded"}</TableCell>
                  {data.canManage && (
                    <TableCell className="text-right">
                      {m.role !== "owner" && (
                        <Button variant="outline" size="sm" onClick={() => void run(() => actions.remove(m.userId))} disabled={busy}>
                          <Trash2 />
                          Remove
                        </Button>
                      )}
                    </TableCell>
                  )}
                </TableRow>
              ))
            ) : (
              <TableRow>
                <TableCell colSpan={5} className="py-10 text-center text-muted-foreground">
                  {data.members.length ? "No results found" : "No members yet."}
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </ListLayout>
    </div>
  )
}

export function InvitationsTab({ workspace, data, actions }: { workspace: Workspace; data: MembersData; actions: MembersActions }) {
  const [query, setQuery] = useState("")
  const [role, setRole] = useState<string[]>([])
  const [error, setError] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const rows = useMemo(() => data.invites.filter((i) => (!role.length || role.includes(i.role)) && matches(query, i.email, i.role)), [data.invites, query, role])
  const { page, pages, shown, setPage } = usePaged(rows)
  if (!data.supported) return <NotSupported data={data} />
  if (!data.canManage)
    return (
      <p className="py-3 text-sm text-muted-foreground" data-tab-panel="invitations" data-read-only>
        Only the workspace&apos;s owners and admins see its pending invitations.
      </p>
    )

  const withdraw = async (id: string) => {
    if (busy) return
    setBusy(true)
    setError(await actions.revoke(id))
    setBusy(false)
  }
  const exportCsv = () =>
    downloadCsv(`${workspace.name}-invitations.csv`, toCsv(["Email", "Role", "Sent"], rows.map((i) => [i.email, i.role, i.sentAt?.slice(0, 10) ?? null])))

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3" data-tab-panel="invitations">
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <ListLayout
        search={query}
        onSearch={setQuery}
        searchLabel="Search invitations by email or role"
        actions={
          <>
            <FiltersPopover facets={[{ id: "role", label: "Role", options: ASSIGNABLE_OPTIONS, selected: role, onChange: setRole }]} onClear={() => setRole([])} />
            <ExportCsv onClick={exportCsv} disabled={!rows.length} />
          </>
        }
        cta={<InviteMember workspace={workspace} onInvite={actions.invite} />}
        page={page}
        pages={pages}
        total={rows.length}
        onPage={setPage}
      >
        <Table>
          <TableHeader className="sticky top-0 bg-card">
            <TableRow>
              <TableHead>Email</TableHead>
              <TableHead>Role</TableHead>
              <TableHead>Sent</TableHead>
              <TableHead className="text-right">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {shown.length ? (
              shown.map((i) => (
                <TableRow key={i.id} data-invite-row={i.id}>
                  <TableCell className="font-medium">
                    <Mail className="mr-2 inline size-4 text-muted-foreground" />
                    {i.email}
                  </TableCell>
                  <TableCell>
                    <Badge variant="outline">{roleName(i.role)}</Badge>
                  </TableCell>
                  <TableCell className="text-muted-foreground">{dateOf(i.sentAt) ?? "Not recorded"}</TableCell>
                  <TableCell className="text-right">
                    <Button variant="outline" size="sm" onClick={() => void withdraw(i.id)} disabled={busy}>
                      Withdraw
                    </Button>
                  </TableCell>
                </TableRow>
              ))
            ) : (
              <TableRow>
                <TableCell colSpan={4} className="py-10 text-center whitespace-normal text-muted-foreground" data-empty-row>
                  {data.invites.length ? "No results found" : <EmptyState title="Invite your first member" body="Someone you invite can sign in to Mynt and join this workspace; their invitation waits here until they accept it." action={<InviteMember workspace={workspace} onInvite={actions.invite} />} />}
                </TableCell>
              </TableRow>
            )}
          </TableBody>
        </Table>
      </ListLayout>
    </div>
  )
}
