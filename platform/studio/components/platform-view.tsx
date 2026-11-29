"use client"

// One section of the platform admin (/platform/<section>, /platform/<section>/<id>), for Mynt's own staff: across all
// workspaces and firms, never a workspace picked in the studio. Overview, Workspaces, Firms, Vendors, Audit
// trails (the audit log, and every workspace's production code reviews: /platform/audit?tab=reviews), Risk models, Risk register, Agent benchmarks and Platform settings, each its own page in the platform admin's sidebar
// (components/platform-shell.tsx). There is no Apps, People, Products or Licences section: people are each firm's and
// workspace's Members, products each firm's Products tab, and licences the Regulated firms section's Licences tab
// (/platform/firms?tab=licences) and each firm's. Each is a read view; its changes are labelled buttons
// opening sheets. A row's Open goes to /platform/<section>/<id>, and Back to the section. The pages themselves are
// served only to Mynt admins (app/(platform) answers 404 to anyone else).
import { useRouter, useSearchParams } from "next/navigation"

import { AuditTab } from "@/components/admin-audit"
import { BenchmarksTab } from "@/components/admin-benchmarks"
import { FIRM_DETAIL_TABS, FirmsTab, type FirmDetailTab } from "@/components/admin-firms"
import { OverviewTab } from "@/components/admin-overview"
import { RiskModelsTab } from "@/components/admin-risk-models"
import { RiskRegisterTab } from "@/components/admin-risk-register"
import { SettingsTab } from "@/components/admin-settings"
import { VendorsTab } from "@/components/admin-vendors"
import { WorkspacesTab } from "@/components/admin-workspaces"
import { adminHref, firmsHref, firmsTabOf, type AdminTab } from "@/lib/admin"
import { auditHref, auditViewOf } from "@/lib/admin-audit"
import { settingsHref, settingsTabOf } from "@/lib/platform-settings"

export function PlatformSection({ tab, id }: { tab: AdminTab; id: string | null }) {
  const router = useRouter()
  const query = useSearchParams()
  const open = (t: AdminTab) => (next: string) => router.push(adminHref(t, next))
  const back = (t: AdminTab) => () => router.push(adminHref(t))
  // A firm's page opens on the tab its address names (/platform/firms/<id>?tab=products), Members otherwise.
  const firmTab = FIRM_DETAIL_TABS.find((t) => t === query?.get("tab")) as FirmDetailTab | undefined
  // The Regulated firms section itself opens on the tab its address names (/platform/firms?tab=licences), Regulated firms otherwise.
  const firmsTab = firmsTabOf(query?.get("tab"))
  // Platform settings opens on the tab its address names (/platform/settings?tab=operational), Key vault otherwise.
  const settingsTab = settingsTabOf(query?.get("tab"))
  // Audit trails opens on the tab its address names (/platform/audit?tab=reviews), the audit log otherwise.
  const auditView = auditViewOf(query?.get("tab"))
  // The page is as tall as the window under the header (min-h-0 flex-1) and hands that height down: a list's table
  // is a box of what's left, and its rows scroll inside it (components/admin-kit.tsx, "The height chain"). The page's
  // own overflow-y-auto is for the Overview's cards, and the last resort in a window too short for a table.
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto" data-admin-page data-platform-section={tab}>
      <div className="@container/main flex w-full flex-1 flex-col gap-4 p-4 lg:gap-5 lg:p-6">
        {tab === "overview" && <OverviewTab />}
        {tab === "workspaces" && <WorkspacesTab id={id} onOpen={open("workspaces")} onBack={back("workspaces")} />}
        {tab === "firms" && <FirmsTab id={id} onOpen={open("firms")} onBack={back("firms")} initialTab={firmTab} tab={firmsTab} onTab={(t) => router.push(firmsHref(t))} />}
        {tab === "vendors" && <VendorsTab />}
        {tab === "audit" && <AuditTab id={id} view={auditView} onView={(v) => router.push(auditHref(v))} onOpen={(next) => router.push(auditHref(auditView, next))} onBack={() => router.push(auditHref(auditView))} />}
        {tab === "risk-models" && <RiskModelsTab id={id} onOpen={open("risk-models")} onBack={back("risk-models")} />}
        {tab === "risk-register" && <RiskRegisterTab id={id} onOpen={open("risk-register")} onBack={back("risk-register")} />}
        {tab === "benchmarks" && <BenchmarksTab id={id} onOpen={open("benchmarks")} onBack={back("benchmarks")} />}
        {tab === "settings" && <SettingsTab tab={settingsTab} onTab={(t) => router.push(settingsHref(t))} />}
      </div>
    </div>
  )
}
