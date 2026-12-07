"use client"

// From shadcn/ui's sidebar-07 block (team-switcher.tsx, MIT): the workspace switcher at the top
// of the sidebar. Its menu lists the user's workspaces, then the selected workspace's own settings
// for those allowed them (Rename workspace, Archive or Unarchive workspace, each opening a Sheet:
// components/workspace-settings.tsx), Invitations (N) when they have pending ones, and Create
// workspace (the shared Create workspace drawer, components/create-workspace-drawer.tsx). The workspace's members are on the Settings page, a fixed item in the sidebar.
import * as React from "react"
import { Archive, ChevronsUpDown, Link2, Mail, Pencil, Plus, RotateCcw } from "lucide-react"

import { CreateWorkspaceDrawer } from "@/components/create-workspace-drawer"
import { InvitationsList } from "@/components/invitations"
import {
  allowedSettings,
  SETTING_LABELS,
  WorkspaceSettingSheets,
  type WorkspaceSetting,
  type WorkspaceSettings,
} from "@/components/workspace-settings"

import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog"
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu"
import {
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  useSidebar,
} from "@/components/ui/sidebar"
import type { Invitation } from "@/lib/invitations"
import type { Workspace } from "@/lib/workspaces"

const initial = (name: string) => (name.trim()[0] ?? "W").toUpperCase()
const SETTING_ICONS = { rename: Pencil, archive: Archive, unarchive: RotateCcw, relink: Link2 } as const

export function TeamSwitcher({
  workspaces,
  selected,
  supported,
  onSelect,
  onCreate,
  invitations = [],
  onAnswerInvitation = async () => null,
  settings,
}: {
  workspaces: Workspace[]
  selected: Workspace
  supported: boolean
  onSelect: (id: string) => void
  onCreate: (name: string) => Promise<string | null> // an error to show, or null
  invitations?: Invitation[]
  onAnswerInvitation?: (id: string, action: "accept" | "decline") => Promise<string | null>
  settings?: WorkspaceSettings // the selected workspace's settings and their calls; none: no settings items
}) {
  const [showInvitations, setShowInvitations] = React.useState(false)
  const { isMobile } = useSidebar()
  const [creating, setCreating] = React.useState(false)
  const [setting, setSetting] = React.useState<WorkspaceSetting | null>(null)
  // Only for the workspace the info describes (never a stale one's, while the next loads).
  const allowed = settings?.info && settings.info.workspace.id === selected.id ? allowedSettings(settings.info) : []

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <SidebarMenuButton
              size="lg"
              aria-label="Switch workspace"
              className="data-[state=open]:bg-sidebar-accent data-[state=open]:text-sidebar-accent-foreground"
            >
              <div className="flex aspect-square size-8 items-center justify-center rounded-lg bg-sidebar-primary font-semibold text-sidebar-primary-foreground">
                {initial(selected.name)}
              </div>
              <div className="grid flex-1 text-left text-sm leading-tight">
                <span className="truncate font-medium">{selected.name}</span>
                <span className="truncate text-xs capitalize">{selected.implicit ? "Workspace" : selected.role}</span>
              </div>
              <ChevronsUpDown className="ml-auto" />
            </SidebarMenuButton>
          </DropdownMenuTrigger>
          <DropdownMenuContent
            className="w-(--radix-dropdown-menu-trigger-width) min-w-56 rounded-lg"
            align="start"
            side={isMobile ? "bottom" : "right"}
            sideOffset={4}
          >
            <DropdownMenuLabel className="text-xs text-muted-foreground">Workspaces</DropdownMenuLabel>
            {workspaces.map((w) => (
              <DropdownMenuItem key={w.id} onClick={() => onSelect(w.id)} className="gap-2 p-2">
                <div className="flex size-6 items-center justify-center rounded-md border text-xs font-medium">
                  {initial(w.name)}
                </div>
                <span className="flex-1 truncate">{w.name}</span>
                {w.id === selected.id && <span className="text-xs text-muted-foreground">Current</span>}
              </DropdownMenuItem>
            ))}
            <DropdownMenuSeparator />
            {allowed.map((k) => {
              const Icon = SETTING_ICONS[k]
              return (
                <DropdownMenuItem key={k} className="gap-2 p-2" onSelect={() => setSetting(k)} data-workspace-setting={k}>
                  <div className="flex size-6 items-center justify-center rounded-md border bg-transparent">
                    <Icon className="size-4" />
                  </div>
                  <div className="font-medium">{SETTING_LABELS[k]}</div>
                </DropdownMenuItem>
              )
            })}
            {allowed.length > 0 && <DropdownMenuSeparator />}
            {invitations.length > 0 && (
              <DropdownMenuItem className="gap-2 p-2" onSelect={() => setShowInvitations(true)}>
                <div className="flex size-6 items-center justify-center rounded-md border bg-transparent">
                  <Mail className="size-4" />
                </div>
                <div className="font-medium">Invitations ({invitations.length})</div>
              </DropdownMenuItem>
            )}
            {/* Until Mynt supports workspaces the item says so, rather than opening a form that can't be sent. */}
            <DropdownMenuItem className="gap-2 p-2" disabled={!supported} onSelect={() => setCreating(true)} data-create-workspace>
              <div className="flex size-6 items-center justify-center rounded-md border bg-transparent">
                <Plus className="size-4" />
              </div>
              <div className="flex flex-col">
                <span className="font-medium">Create workspace</span>
                {!supported && (
                  <span className="text-xs text-muted-foreground" data-unavailable>
                    Workspaces come with Mynt&apos;s next update. For now, everything is in your Personal workspace.
                  </span>
                )}
              </div>
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>

        {settings?.info && (
          <WorkspaceSettingSheets open={setting} onClose={() => setSetting(null)} workspace={settings.info.workspace} actions={settings.actions} />
        )}

        <Dialog open={showInvitations && invitations.length > 0} onOpenChange={setShowInvitations}>
          <DialogContent className="sm:max-w-lg" aria-describedby={undefined}>
            <DialogHeader>
              <DialogTitle>Invitations</DialogTitle>
            </DialogHeader>
            <InvitationsList invitations={invitations} onAnswer={onAnswerInvitation} />
          </DialogContent>
        </Dialog>

        {supported && creating && <CreateWorkspaceDrawer onCreate={onCreate} onClose={() => setCreating(false)} />}
      </SidebarMenuItem>
    </SidebarMenu>
  )
}
