// The visual harness's legal-entity screens (Settings → Entities and an entity's page, components/entities-view.tsx),
// from test/entities.test.tsx's fixtures, with their API answered here. Not part of the app.
import { useState } from "react"

import { EntitiesTab, EntityPageView, type EntitiesData } from "@/components/entities-view"
import { fromDriveListing, fromEntityOverview, fromObligationTypes, fromSecretarial, fromWorkspaceEntities, type EntityTab } from "@/lib/entities"

const ENT = "22222222-2222-4222-8222-222222222222"
const FOLDER = "33333333-3333-4333-8333-333333333333"
const FILE = "44444444-4444-4444-8444-444444444444"
const LIMITS = { storage: { configured: true, missing: [] }, max_bytes: 26214400, file_types: ["pdf", "png"], link_seconds: 300, malware_scan: "not_scanned", malware_scan_words: "Not scanned: this Mynt has no malware scanner." }

const entities = (empty: boolean): EntitiesData => ({
  supported: true,
  ...fromWorkspaceEntities({
    entities: empty
      ? []
      : [
          { entity_id: ENT, name: "Acme Holdings Inc", legal_form: "company_private", can_read: true, can_write: true, drive: { folders: 7, files: 3, expired: 1, expiring: 2 }, secretarial: { total: 2, overdue: 1, due: 0 } },
          { entity_id: "77777777-7777-4777-8777-777777777777", name: "Other Co LLC", can_read: false, can_write: false, drive: null, secretarial: null },
        ],
    can_link: { own_firm: { entity_id: ENT, name: "Acme Holdings Inc" }, any_firm: true },
    limits: LIMITS,
  }),
})

const overview = fromEntityOverview({
  entity: { id: ENT, name: "Acme Holdings Inc", legal_form: "company_private", incorporation: { country: "us", subdivision: "us-xx" }, identifiers: [{ scheme: "us_ein", value: "00-0000000" }], status: "active" },
  you: { read: true, write: true, member: true },
  workspaces: [{ id: "w1", name: "Acme apps" }],
  drive: { folders: 7, files: 3, expired: 1, expiring: 0, stored_bytes: null },
  secretarial: { total: 2, overdue: 1, due: 0 },
  members: [{ user_id: "u1", name: "Olga", roles: ["developer"] }],
  licences: [],
  limits: LIMITS,
})!

const LISTING = {
  supported: true,
  listing: fromDriveListing({
    folder: { id: FOLDER, name: "Governance" },
    breadcrumb: [{ id: FOLDER, name: "Governance" }],
    folders: [{ id: "88888888-8888-4888-8888-888888888888", name: "2026", files: 0, shared_with_sponsors: true, shared: true }],
    files: [
      { id: FILE, name: "minutes.pdf", folder_id: FOLDER, document_type: "minutes", document_type_label: "Meeting minutes", effective_date: "2026-03-31", expiry_date: "2020-01-01", expiry_state: "expired", version: 2, size_bytes: null, preview: true, uploaded_by: { name: "Olga" }, uploaded_at: "2026-04-01T10:00:00.000Z" },
    ],
    you: { write: true },
  }),
  types: [
    { id: "minutes", label: "Meeting minutes", folder: "governance" },
    { id: "other", label: "Other", folder: null },
  ],
}

const calendar = (empty: boolean) =>
  fromSecretarial({
    totals: empty ? { overdue: 0, due: 0, upcoming: 0, done: 0, not_applicable: 0 } : { overdue: 1, due: 0, upcoming: 1, done: 0, not_applicable: null },
    obligations: empty
      ? []
      : [
          { id: "66666666-6666-4666-8666-666666666666", type: { id: "annual_report_state", name: "Annual report" }, title: "Annual report to the state", authority: "State office (example)", frequency: "annual", next_due: "2026-01-01", status: "overdue", responsible: { user_id: "u1", name: "Olga" }, evidence: [] },
          { id: "99999999-9999-4999-8999-999999999999", type: { id: "board_meeting", name: "Board meeting" }, title: "Board meeting", frequency: "quarterly", next_due: null, status: "upcoming", evidence: [{ file_id: FILE, name: "minutes.pdf" }] },
        ],
    you: { write: true },
  })
const types = fromObligationTypes({
  types: [
    { id: "annual_report_state", name: "Annual report to the state of incorporation", description: "Where the state of incorporation requires one.", default_frequency: "annual", authority_hint: "The state's filing office, in your advisers' words" },
    { id: "board_meeting", name: "Board meeting", description: "A meeting of the board, with minutes.", default_frequency: "quarterly" },
  ],
})

const empty = () => new URLSearchParams(window.location.search).get("screen")?.endsWith("-empty") ?? false

/** The entity routes' answers, or undefined for another path. */
export function entitiesApi(path: string): unknown {
  if (/^\/api\/entities\/[^/]+\/documents$/.test(path)) return LISTING
  if (/^\/api\/entities\/[^/]+\/secretarial$/.test(path)) return { supported: true, calendar: calendar(empty()), types }
  if (path === "/api/admin/firms") return { firms: [{ id: ENT, name: "Acme Holdings Inc", legalForm: "company_private", country: "us" }, { id: "55555555-5555-4555-8555-555555555555", name: "Harbor Bank", legalForm: "company_public", country: "us" }, { id: "66666666-6666-4666-8666-555555555555", name: "Prairie Trust", legalForm: "trust", country: "us" }] }
  return undefined
}

function Entity({ tab }: { tab: EntityTab }) {
  const [t, setT] = useState<EntityTab>(tab)
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <div className="@container/main flex min-h-0 w-full flex-1 flex-col gap-4 p-4 lg:gap-5 lg:p-6">
        <EntityPageView overview={overview} tab={t} onTab={setT} />
      </div>
    </div>
  )
}

function Entities({ none }: { none: boolean }) {
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <div className="@container/main flex min-h-0 w-full flex-1 flex-col gap-4 p-4 lg:gap-5 lg:p-6">
        <EntitiesTab workspaceId="w1" data={entities(none)} canManage onChanged={() => undefined} onOpen={() => undefined} />
      </div>
    </div>
  )
}

export const ENTITY_SCREENS: Record<string, { path: string; render: () => React.ReactNode }> = {
  "settings-entities": { path: "/settings", render: () => <Entities none={false} /> },
  "settings-entities-empty": { path: "/settings", render: () => <Entities none /> },
  "entity-documents": { path: `/settings/entities/${ENT}`, render: () => <Entity tab="documents" /> },
  "entity-secretarial": { path: `/settings/entities/${ENT}`, render: () => <Entity tab="secretarial" /> },
  "entity-secretarial-empty": { path: `/settings/entities/${ENT}`, render: () => <Entity tab="secretarial" /> },
}
