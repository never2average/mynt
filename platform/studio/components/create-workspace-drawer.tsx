"use client"

// Create workspace, the same drawer wherever it's offered: the workspace switcher's menu (components/team-switcher.tsx)
// and the first-run step for a developer with no workspace yet (components/studio-gates.tsx). One field, its name;
// Enter creates it. Mynt's refusal ("That name is taken") goes on the field.
import { z } from "zod"

import { FormDrawer, TextField } from "@/components/form-drawer"

const schema = z.object({ name: z.string().trim().min(1, "Name the workspace.").max(80, "80 characters at most.") })

export function CreateWorkspaceDrawer({ onCreate, onClose }: { onCreate: (name: string) => Promise<string | null>; onClose: () => void }) {
  return (
    <FormDrawer
      id="create-workspace"
      title="Create workspace"
      description="A workspace keeps its own apps, members and products. You're its owner."
      thing="Workspace"
      done="created"
      schema={schema}
      defaultValues={{ name: "" }}
      fields={{ name: "name" }}
      onSubmit={async (v) => {
        const failed = await onCreate(v.name)
        return failed ? { ok: false, message: failed, field: "name" } : { ok: true }
      }}
      onClose={onClose}
    >
      <TextField name="name" label="Workspace name" description="For example, your company or team" maxLength={80} autoComplete="organization" />
    </FormDrawer>
  )
}
