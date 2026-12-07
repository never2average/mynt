"use client"

// Platform admin → Regulated firms → a firm's Documents and Secretarial tabs: the firm's document drive and its
// secretarial calendar, read-only (a Mynt admin reads every entity's; nothing here changes them). The same views as an
// entity's page in Settings (components/entity-drive.tsx, components/entities-view.tsx), over the admin routes.
import { useState } from "react"

import { KpiRow } from "@/components/charts"
import { DriveBrowser } from "@/components/entity-drive"
import { ObligationPeek, SecretarialTable, secretarialKpis, useCalendar } from "@/components/entities-view"
import { Skeleton } from "@/components/ui/skeleton"
import type { Obligation } from "@/lib/entities"

export function FirmDocumentsTab({ firm }: { firm: { id: string; name: string } }) {
  const base = `/api/admin/firms/${encodeURIComponent(firm.id)}/documents`
  return (
    <div className="flex flex-col gap-3 p-3" data-firm-documents>
      <DriveBrowser base={base} linkBase={base} limits={null} writable={false} entityName={firm.name} />
    </div>
  )
}

export function FirmSecretarialTab({ firm }: { firm: { id: string; name: string } }) {
  const { state } = useCalendar(`/api/admin/firms/${encodeURIComponent(firm.id)}/secretarial`)
  const [peek, setPeek] = useState<Obligation | null>(null)
  if (state.kind === "loading") return <Skeleton className="m-3 h-40" data-loading />
  if (state.kind === "error")
    return (
      <p role="alert" className="p-4 text-sm text-muted-foreground">
        {`Not available. ${state.message}`}
      </p>
    )
  return (
    <div className="flex flex-col gap-3 p-3" data-firm-secretarial>
      <KpiRow kpis={secretarialKpis(state.calendar)} />
      <p className="text-xs text-muted-foreground">The firm&apos;s corporate housekeeping, apart from its products&apos; compliance. Overdue obligations never block a promotion.</p>
      <SecretarialTable calendar={state.calendar} onRow={setPeek} />
      <ObligationPeek obligation={peek} docsLink={(id) => `/api/admin/firms/${encodeURIComponent(firm.id)}/documents/${encodeURIComponent(id)}/link?view=1`} onClose={() => setPeek(null)} />
    </div>
  )
}
