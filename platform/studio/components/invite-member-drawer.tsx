"use client"

// Invite member, the same drawer everywhere it's offered: a workspace's Members tab (its owners and admins), a
// workspace's and a firm's page in the platform admin. An email (labelled on top, checked when it's left and when
// it's sent), then the role: one of a workspace's roles (radio buttons, each saying what it lets them do), or a firm's
// roles (checkboxes; at least one). After it's sent, the drawer closes, the list behind shows the invitation shaded and
// a toast says "Member invited".
import { z } from "zod"

import { CheckboxGroupField, FormDrawer, RadioField, TextField, type Option, type Outcome } from "@/components/form-drawer"

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
export const EMAIL_HELP = "An email address, like name@example.com"

const email = z
  .string()
  .trim()
  .min(1, "Enter their email address.")
  .max(320, "320 characters at most.")
  .refine((v) => EMAIL.test(v), "That isn't an email address.")
  .transform((v) => v.toLowerCase())

const oneRole = z.object({ email, role: z.string().min(1, "Choose their role.") })
const manyRoles = z.object({ email, roles: z.array(z.string()).min(1, "Choose at least one role.") })

export type InviteRoles =
  | { mode: "one"; options: readonly Option[]; initial: string; label?: string }
  | { mode: "many"; options: readonly Option[]; initial: string[]; label?: string }

/** Invite member: email, then the role(s). `send` posts it; its Outcome's key is the invitation's row in the list. */
export function InviteMemberDrawer({
  id = "invite-member",
  description,
  roles,
  send,
  onAdded,
  onClose,
  note,
}: {
  id?: string
  description: string
  roles: InviteRoles
  send: (email: string, roles: string[]) => Promise<Outcome>
  onAdded?: () => void
  onClose: () => void
  note?: React.ReactNode // under the fields: what signing in will be like
}) {
  const fields = <TextField name="email" label="Email" type="email" autoComplete="off" description={EMAIL_HELP} maxLength={320} />
  return roles.mode === "one" ? (
    <FormDrawer id={id} title="Invite member" description={description} thing="Member" done="invited" schema={oneRole} defaultValues={{ email: "", role: roles.initial }} onSubmit={(v) => send(v.email, [v.role])} onAdded={onAdded} onClose={onClose}>
      {fields}
      <RadioField name="role" label={roles.label ?? "Role"} options={roles.options} />
      {note}
    </FormDrawer>
  ) : (
    <FormDrawer id={id} title="Invite member" description={description} thing="Member" done="invited" schema={manyRoles} defaultValues={{ email: "", roles: roles.initial }} onSubmit={(v) => send(v.email, v.roles)} onAdded={onAdded} onClose={onClose}>
      {fields}
      <CheckboxGroupField name="roles" label={roles.label ?? "Role for this firm"} options={roles.options} />
      {note}
    </FormDrawer>
  )
}
