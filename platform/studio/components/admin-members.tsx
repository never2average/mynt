"use client"

// The platform admin's people, where they belong (lib/admin-members.ts): each firm's and each workspace's Members tab,
// a table (name, email, role, status in words) with each row's Change role and Remove from firm (or Remove from
// workspace, or Withdraw invitation) in its actions menu, each opening its sheet, and Invite member on the page. The Overview's header keeps Invite person: an email, what they join (a firm or
// a workspace, picked by typing its name) and their role there; it does what that page's Invite member does.
// Mynt's admin role is never given from here. Server-renderable for the tests.
import { useCallback, useEffect, useMemo, useState } from "react"
import { useFormContext } from "react-hook-form"
import { z } from "zod"
import { UserCog, UserMinus, UserPlus } from "lucide-react"

import { ACTIONS, AdminSheet, AdminTable, Field, fieldClass, RowActions, useAdminAction, useAdminData } from "@/components/admin-kit"
import { CheckboxGroupField, FormDrawer, RadioField, send, TextField, type Option } from "@/components/form-drawer"
import { InviteMemberDrawer } from "@/components/invite-member-drawer"
import { PickerField } from "@/components/search-picker"
import { StatusDot } from "@/components/promotion-view"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { dateOf, type AdminWorkspace, type Firm, type FirmMember, type WorkspaceDetail } from "@/lib/admin"
import {
  firmRoleChange,
  firmRoleOptions,
  firmRolesWords,
  joinTargets,
  MEMBER_STATUS_LABELS,
  WORKSPACE_MEMBER_ROLES,
  WORKSPACE_ROLE_HELP,
  WORKSPACE_ROLE_LABELS,
  workspaceMemberRows,
  type JoinTarget,
  type MemberStatus,
  type WorkspaceMemberRole,
  type WorkspaceMemberRow,
} from "@/lib/admin-members"
import { changeWords, SIGN_IN_PREVIEW } from "@/lib/people"

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
export const emailOk = (v: string) => v.trim().length <= 320 && EMAIL.test(v.trim())
export const EMAIL_HINT = "An email address, like name@example.com"

export const firmMembersUrl = (firmId: string) => `/api/admin/firms/${encodeURIComponent(firmId)}/members`
export const workspaceMembersUrl = (workspaceId: string) => `/api/admin/workspaces/${encodeURIComponent(workspaceId)}/members`

export function MemberStatusMark({ status }: { status: MemberStatus }) {
  return <StatusDot tone={status === "signed_in" ? "green" : "blue"} label={MEMBER_STATUS_LABELS[status]} data-member-status={status} />
}

function RoleChecks({ options, picked, onPicked }: { options: { value: string; label: string }[]; picked: string[]; onPicked: (r: string[]) => void }) {
  const toggle = (r: string) => onPicked(picked.includes(r) ? picked.filter((x) => x !== r) : [...picked, r])
  return (
    <fieldset className="flex flex-col gap-2 text-sm" data-member-roles>
      <legend className="mb-1">Role for this firm</legend>
      {options.map((r) => (
        <label key={r.value} className="flex items-center gap-2">
          <input type="checkbox" checked={picked.includes(r.value)} onChange={() => toggle(r.value)} data-role={r.value} />
          {r.label}
        </label>
      ))}
    </fieldset>
  )
}

function WorkspaceRoleSelect({ role, onRole }: { role: WorkspaceMemberRole; onRole: (r: WorkspaceMemberRole) => void }) {
  return (
    <Field label="Role in this workspace">
      <select className={fieldClass} value={role} onChange={(e) => onRole(e.target.value as WorkspaceMemberRole)} data-workspace-role>
        {WORKSPACE_MEMBER_ROLES.map((r) => (
          <option key={r} value={r}>
            {WORKSPACE_ROLE_HELP[r]}
          </option>
        ))}
      </select>
    </Field>
  )
}

// ---- a firm's members ----

/** Invite member at a firm: an email allowed to sign in with the firm's role(s) picked (keeping any roles they have), then added to it. */
export function InviteFirmMemberSheet({ firm, open, onClose, onDone, fetcher }: { firm: Pick<Firm, "id" | "name" | "types">; open: boolean; onClose: () => void; onDone: () => void; fetcher?: typeof fetch }) {
  if (!open) return null
  const options = firmRoleOptions(firm)
  return (
    <InviteMemberDrawer
      description={`Lets someone sign in to Mynt with the role you pick, and makes them a member of ${firm.name}. Roles they already have are kept. Its members are told.`}
      roles={{ mode: "many", options, initial: options.length === 1 ? [options[0].value] : [] }}
      send={async (email, roles) => {
        const out = await send(firmMembersUrl(firm.id), { action: "invite", email, roles }, { fetcher })
        return out.ok ? { ...out, key: `invited:${email}` } : out
      }}
      note={<p className="rounded-md bg-muted/50 p-3 text-sm">{SIGN_IN_PREVIEW}</p>}
      onAdded={onDone}
      onClose={onClose}
    />
  )
}

/** Change role at a firm: its roles become exactly the ones picked; any other role they hold stays. */
export function ChangeFirmRoleSheet({ firm, member, onClose, onDone, fetcher }: { firm: Pick<Firm, "id" | "name" | "types">; member: FirmMember | null; onClose: () => void; onDone: () => void; fetcher?: typeof fetch }) {
  const { busy, error, result, run, reset } = useAdminAction(fetcher)
  const options = firmRoleOptions(firm)
  const [roles, setRoles] = useState<string[]>([])
  useEffect(() => {
    if (!member) return
    reset()
    setRoles(member.roles.map((r) => (r === "innovator" ? "developer" : r)).filter((r) => options.some((o) => o.value === r)))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [member, reset])
  const preview = member ? firmRoleChange(member.roles, roles) : null
  return (
    <AdminSheet id="change-firm-role" open={member !== null} onClose={onClose} title="Change role" description={`${member?.email ?? member?.name ?? "This member"}'s role at ${firm.name}. Roles they hold outside the firm (Mynt admin, user) stay.`} error={error} result={result}>
      <form
        className="flex flex-col gap-3"
        data-change-firm-role-form
        onSubmit={async (e) => {
          e.preventDefault()
          if (!member?.email || !roles.length) return
          const r = await run(firmMembersUrl(firm.id), { action: "change_role", email: member.email.toLowerCase(), roles })
          if (r?.ok) onDone()
        }}
      >
        <RoleChecks options={options} picked={roles} onPicked={setRoles} />
        {preview && roles.length > 0 && (
          <p className="rounded-md bg-muted/50 p-3 text-sm" data-role-preview>
            {changeWords(preview)}
          </p>
        )}
        <div>
          <Button type="submit" disabled={busy || !member?.email || !roles.length} data-change-firm-role-submit>
            <UserCog />
            {busy ? "Changing…" : "Change role"}
          </Button>
        </div>
      </form>
    </AdminSheet>
  )
}

/** Remove from a firm, once their email is typed again. They keep their sign-in and roles. */
export function RemoveFirmMemberSheet({ firm, member, onClose, onDone, fetcher }: { firm: Pick<Firm, "id" | "name">; member: FirmMember | null; onClose: () => void; onDone: () => void; fetcher?: typeof fetch }) {
  const { busy, error, result, run, reset } = useAdminAction(fetcher)
  const [typed, setTyped] = useState("")
  useEffect(() => {
    if (!member) return
    reset()
    setTyped("")
  }, [member, reset])
  const email = member?.email?.toLowerCase() ?? ""
  const confirmed = Boolean(email) && typed.trim().toLowerCase() === email
  return (
    <AdminSheet id="remove-firm-member" open={member !== null} onClose={onClose} title="Remove from firm" description={`Takes ${email || "them"} out of ${firm.name}: they stop acting for it at once, and a licence provider loses its standing there. They can still sign in to Mynt. Its members are told.`} error={error} result={result}>
      <form
        className="flex flex-col gap-3"
        data-remove-firm-member-form
        onSubmit={async (e) => {
          e.preventDefault()
          if (!confirmed) return
          const r = await run(firmMembersUrl(firm.id), { action: "remove", email, confirm_email: typed.trim().toLowerCase() })
          if (r?.ok) onDone()
        }}
      >
        <Field label="Type their email to confirm">
          <Input value={typed} onChange={(e) => setTyped(e.target.value)} maxLength={320} data-confirm-email />
        </Field>
        <div>
          <Button type="submit" variant="destructive" disabled={busy || !confirmed} data-remove-firm-member-submit>
            <UserMinus />
            {busy ? "Removing…" : "Remove from firm"}
          </Button>
        </div>
      </form>
    </AdminSheet>
  )
}

const NO_EMAIL = "Mynt has no email for this account"
export const INVITE_ROLE_NOTE = "Withdraw the invitation and invite them again with another role"

/** A firm's Members tab: name, email, roles, status, and each row's actions menu (Change role, Remove from firm). */
export function FirmMembersTable({ firm, onChanged = () => undefined, fetcher }: { firm: Firm; onChanged?: () => void; fetcher?: typeof fetch }) {
  const [changing, setChanging] = useState<FirmMember | null>(null)
  const [removing, setRemoving] = useState<FirmMember | null>(null)
  const [dirty, setDirty] = useState(false)
  const close = () => {
    setChanging(null)
    setRemoving(null)
    if (dirty) {
      setDirty(false)
      onChanged()
    }
  }
  return (
    <>
      <AdminTable
        head={["Name", "Email", "Role", "Status", ACTIONS]}
        cols={["w-[24%]", "w-[30%]", null, null, null]}
        rowKeys={[...firm.members.map((m) => m.id), ...(firm.invited ?? []).map((m) => `invited:${m.email}`)]}
        rows={[
          ...firm.members.map((m) => [
          m.name ?? "—",
          m.email ?? "—",
          firmRolesWords(m.roles),
          // The firm's members are accounts that have signed in; people added before that follow, as invited.
          <MemberStatusMark key="s" status="signed_in" />,
          <RowActions
            key="a"
            name={m.name ?? m.email ?? "this member"}
            actions={[
              { label: "Change role", onSelect: () => setChanging(m), disabled: !m.email, why: NO_EMAIL, attrs: { "data-change-role": m.id } },
              { label: "Remove from firm", onSelect: () => setRemoving(m), destructive: true, disabled: !m.email, why: NO_EMAIL, attrs: { "data-remove-member": m.id } },
            ]}
          />,
          ]),
          // Added before they signed in: they join the firm when they first do. Remove cancels that.
          ...(firm.invited ?? []).map((m) => [
            "—",
            m.email,
            firmRolesWords(m.roles),
            <MemberStatusMark key="s" status="invited" />,
            <RowActions key="a" name={m.email} actions={[{ label: "Remove from firm", onSelect: () => setRemoving({ id: `invited:${m.email}`, name: null, email: m.email, roles: m.roles }), destructive: true, attrs: { "data-remove-member": `invited:${m.email}` } }]} />,
          ]),
        ]}
        empty="No members yet. Invite its people."
      />
      <ChangeFirmRoleSheet firm={firm} member={changing} onClose={close} onDone={() => setDirty(true)} fetcher={fetcher} />
      <RemoveFirmMemberSheet firm={firm} member={removing} onClose={close} onDone={() => setDirty(true)} fetcher={fetcher} />
    </>
  )
}

// ---- a workspace's members ----

export const WORKSPACE_ROLE_OPTIONS = WORKSPACE_MEMBER_ROLES.map((r) => ({ value: r, label: WORKSPACE_ROLE_LABELS[r], description: WORKSPACE_ROLE_HELP[r].replace(/^[^(]*\((.*)\)$/, "$1") }))

/** Invite member to a workspace: the same invitation its owners send (and its organization's), with the role picked. */
export function InviteWorkspaceMemberSheet({ workspace, open, onClose, onDone, fetcher }: { workspace: Pick<AdminWorkspace, "id" | "name">; open: boolean; onClose: () => void; onDone: () => void; fetcher?: typeof fetch }) {
  if (!open) return null
  return (
    <InviteMemberDrawer
      id="invite-workspace-member"
      description={`Invites someone to ${workspace.name}, as its owners do: they can sign in to Mynt and accept the invitation.`}
      roles={{ mode: "one", options: WORKSPACE_ROLE_OPTIONS, initial: "member", label: "Role in this workspace" }}
      send={(email, [role]) => send(workspaceMembersUrl(workspace.id), { action: "invite", email, role }, { fetcher })}
      onAdded={onDone}
      onClose={onClose}
    />
  )
}

export function ChangeWorkspaceRoleSheet({ workspace, row, onClose, onDone, fetcher }: { workspace: Pick<AdminWorkspace, "id" | "name">; row: Extract<WorkspaceMemberRow, { kind: "member" }> | null; onClose: () => void; onDone: () => void; fetcher?: typeof fetch }) {
  const { busy, error, result, run, reset } = useAdminAction(fetcher)
  const [role, setRole] = useState<WorkspaceMemberRole>("member")
  useEffect(() => {
    if (!row) return
    reset()
    setRole((WORKSPACE_MEMBER_ROLES as readonly string[]).includes(row.role) ? (row.role as WorkspaceMemberRole) : "member")
  }, [row, reset])
  return (
    <AdminSheet id="change-workspace-role" open={row !== null} onClose={onClose} title="Change role" description={`${row?.email ?? row?.name ?? "This member"}'s role in ${workspace.name}. A workspace always keeps an owner.`} error={error} result={result}>
      <form
        className="flex flex-col gap-3"
        data-change-workspace-role-form
        onSubmit={async (e) => {
          e.preventDefault()
          if (!row) return
          const r = await run(workspaceMembersUrl(workspace.id), { action: "change_role", user_id: row.userId, role })
          if (r?.ok) onDone()
        }}
      >
        <WorkspaceRoleSelect role={role} onRole={setRole} />
        <div>
          <Button type="submit" disabled={busy || !row || role === row.role} data-change-workspace-role-submit>
            <UserCog />
            {busy ? "Changing…" : "Change role"}
          </Button>
        </div>
      </form>
    </AdminSheet>
  )
}

/** Remove from a workspace (they lose its apps and builds at once), or withdraw an invitation not yet accepted. */
export function RemoveWorkspaceMemberSheet({ workspace, row, onClose, onDone, fetcher }: { workspace: Pick<AdminWorkspace, "id" | "name">; row: WorkspaceMemberRow | null; onClose: () => void; onDone: () => void; fetcher?: typeof fetch }) {
  const { busy, error, result, run, reset } = useAdminAction(fetcher)
  const [sure, setSure] = useState(false)
  useEffect(() => {
    if (!row) return
    reset()
    setSure(false)
  }, [row, reset])
  const invite = row?.kind === "invite"
  const who = row?.email ?? row?.name ?? "them"
  return (
    <AdminSheet
      id="remove-workspace-member"
      open={row !== null}
      onClose={onClose}
      title={invite ? "Withdraw invitation" : "Remove from workspace"}
      description={invite ? `Withdraws ${who}'s invitation to ${workspace.name}. They can be invited again.` : `Takes ${who} out of ${workspace.name}: they lose its apps and builds at once. A workspace can't lose its last owner.`}
      error={error}
      result={result}
    >
      <form
        className="flex flex-col gap-3"
        data-remove-workspace-member-form
        onSubmit={async (e) => {
          e.preventDefault()
          if (!row || !sure) return
          const r = await run(workspaceMembersUrl(workspace.id), row.kind === "invite" ? { action: "revoke_invite", invite_id: row.inviteId } : { action: "remove", user_id: row.userId, confirm: true })
          if (r?.ok) onDone()
        }}
      >
        <label className="flex items-center gap-2 text-sm">
          <input type="checkbox" checked={sure} onChange={(e) => setSure(e.target.checked)} data-confirm-remove />
          {invite ? `Withdraw ${who}'s invitation` : `Remove ${who} from ${workspace.name}`}
        </label>
        <div>
          <Button type="submit" variant="destructive" disabled={busy || !sure} data-remove-workspace-member-submit>
            <UserMinus />
            {busy ? "Working…" : invite ? "Withdraw invitation" : "Remove from workspace"}
          </Button>
        </div>
      </form>
    </AdminSheet>
  )
}

/** A workspace's Members tab: its members (signed in) and its open invitations (not yet signed in), each with Change role and Remove. */
export function WorkspaceMembersTable({ detail, onChanged = () => undefined, fetcher }: { detail: WorkspaceDetail; onChanged?: () => void; fetcher?: typeof fetch }) {
  const rows = useMemo(() => workspaceMemberRows(detail), [detail])
  const [changing, setChanging] = useState<Extract<WorkspaceMemberRow, { kind: "member" }> | null>(null)
  const [removing, setRemoving] = useState<WorkspaceMemberRow | null>(null)
  const [dirty, setDirty] = useState(false)
  const close = () => {
    setChanging(null)
    setRemoving(null)
    if (dirty) {
      setDirty(false)
      onChanged()
    }
  }
  const roleWords = (r: string) => WORKSPACE_ROLE_LABELS[r as WorkspaceMemberRole] ?? r
  return (
    <>
      <AdminTable
        head={["Name", "Email", "Role", "Status", "Since", ACTIONS]}
        cols={["w-[22%]", "w-[28%]", null, null, "w-28", null]}
        rowKeys={rows.map((r) => r.key)}
        rows={rows.map((r) => [
          r.name ?? "—",
          r.email ?? "—",
          roleWords(r.role),
          <MemberStatusMark key="s" status={r.status} />,
          dateOf(r.since),
          <RowActions
            key="a"
            name={r.name ?? r.email ?? "this member"}
            actions={[
              { label: "Change role", onSelect: () => r.kind === "member" && setChanging(r), disabled: r.kind === "invite", why: INVITE_ROLE_NOTE, attrs: { "data-change-role": r.key } },
              { label: r.kind === "invite" ? "Withdraw invitation" : "Remove from workspace", onSelect: () => setRemoving(r), destructive: true, attrs: { "data-remove-member": r.key } },
            ]}
          />,
        ])}
        empty="No members yet."
      />
      <ChangeWorkspaceRoleSheet workspace={detail.workspace} row={changing} onClose={close} onDone={() => setDirty(true)} fetcher={fetcher} />
      <RemoveWorkspaceMemberSheet workspace={detail.workspace} row={removing} onClose={close} onDone={() => setDirty(true)} fetcher={fetcher} />
    </>
  )
}

// ---- Invite person (the Overview's header) ----

type Places = { firms: Firm[]; workspaces: AdminWorkspace[] }

const personSchema = z
  .object({
    email: z
      .string()
      .trim()
      .min(1, "Enter their email address.")
      .refine((v) => emailOk(v), "That isn't an email address.")
      .transform((v) => v.toLowerCase()),
    target: z.string().min(1, "Choose the regulated firm or workspace they join."),
    firmRoles: z.array(z.string()),
    wsRole: z.string(),
  })
  .superRefine((v, ctx) => {
    if (v.target.startsWith("firm:") && !v.firmRoles.length) ctx.addIssue({ code: "custom", path: ["firmRoles"], message: "Choose at least one role." })
  })

/** Invite person: email, then what they join (a firm or a workspace, picked from a searchable list), then their role there. */
export function InvitePersonSheet({ open, onClose, onDone = () => undefined, places, fetcher }: { open: boolean; onClose: () => void; onDone?: () => void; places?: Places | null; fetcher?: typeof fetch }) {
  // The firms and workspaces to pick from: given (tests), or read when the sheet opens.
  const pickFirms = useCallback((b: Record<string, unknown>) => (Array.isArray(b.firms) ? (b.firms as Firm[]) : undefined), [])
  const pickWorkspaces = useCallback((b: Record<string, unknown>) => (Array.isArray(b.workspaces) ? (b.workspaces as AdminWorkspace[]) : undefined), [])
  const firms = useAdminData(open && places === undefined ? "/api/admin/firms" : null, pickFirms)
  const workspaces = useAdminData(open && places === undefined ? "/api/admin/workspaces" : null, pickWorkspaces)
  if (!open) return null
  const loading = places === undefined && (firms.state.kind === "loading" || workspaces.state.kind === "loading")
  const known: Places = places ?? { firms: firms.state.kind === "ready" ? firms.state.data : [], workspaces: workspaces.state.kind === "ready" ? workspaces.state.data : [] }
  const targets = joinTargets(known.firms, known.workspaces, "")
  const options: Option[] = targets.map((t) => ({ value: `${t.kind}:${t.id}`, label: t.name, description: t.hint }))
  const firmOf = (target: string) => (target.startsWith("firm:") ? (known.firms.find((f) => f.id === target.slice(5)) ?? null) : null)
  return (
    <FormDrawer
      id="invite-person"
      title="Invite person"
      description="Invites someone to a firm or a workspace, as that page's Invite member does. Sign-in is invite-only, so this is what lets them in."
      thing="Person"
      done="invited"
      schema={personSchema}
      defaultValues={{ email: "", target: "", firmRoles: [], wsRole: "member" }}
      onSubmit={(v) =>
        v.target.startsWith("firm:")
          ? send(firmMembersUrl(v.target.slice(5)), { action: "invite", email: v.email, roles: v.firmRoles }, { fetcher })
          : send(workspaceMembersUrl(v.target.slice(10)), { action: "invite", email: v.email, role: v.wsRole }, { fetcher })
      }
      onAdded={onDone}
      onClose={onClose}
    >
      {(form) => {
        const target = form.watch("target")
        const firm = firmOf(target)
        return (
          <>
            <TextField name="email" label="Email" type="email" autoComplete="off" description={EMAIL_HINT} maxLength={320} />
            <JoinsField
              options={options}
              loading={loading}
              onPicked={(t) => {
                const f = firmOf(t)
                const opts = f ? firmRoleOptions(f) : []
                form.setValue("firmRoles", opts.length === 1 ? [opts[0].value] : [])
              }}
            />
            {firm && <CheckboxGroupField name="firmRoles" label="Role for this firm" options={firmRoleOptions(firm)} />}
            {target.startsWith("workspace:") && <RadioField name="wsRole" label="Role in this workspace" options={WORKSPACE_ROLE_OPTIONS} />}
          </>
        )
      }}
    </FormDrawer>
  )
}

/** What they join: a regulated firm or a workspace, from a searchable list. */
function JoinsField({ options, loading, onPicked }: { options: Option[]; loading: boolean; onPicked: (target: string) => void }) {
  const { watch } = useFormContext()
  const target = watch("target") as string
  useEffect(() => {
    if (target) onPicked(target)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [target])
  return <PickerField name="target" label="Joins" description="A regulated firm or a workspace: type part of its name." options={options} loading={loading} empty="No regulated firm or workspace matches." searchLabel="Search regulated firms and workspaces" />
}

/** Invite person as a labelled button with its sheet, for the Overview's header. */
export function InvitePersonButton() {
  const [open, setOpen] = useState(false)
  return (
    <>
      <Button size="sm" onClick={() => setOpen(true)} data-header-invite-person>
        <UserPlus />
        Invite person
      </Button>
      <InvitePersonSheet open={open} onClose={() => setOpen(false)} />
    </>
  )
}
