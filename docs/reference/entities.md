# Legal entities: documents and secretarial obligations

A workspace can act for one or more legal entities: the firms Mynt's admins registered by hand. Each entity has a drive for its corporate records and a secretarial calendar for its corporate housekeeping. Both are kept apart from the compliance of its financial products.

The code is in `core/src/entity-drive.ts` (entities, the drive and who may do what), `core/src/secretarial.ts` (the calendar) and `core/src/document-store.ts` (storage, checks and malware scanning). The tables are in `core/src/entity-drive-schema.ts`. Mynt's own lists are JSON files in `core/schemas/entity-drive/`.

## Entities a workspace acts for

A workspace links the firms it acts for. Firms are still added by Mynt's admins by hand (see [Firms and licence review](platform-admin.md#firms-and-licence-review)); linking only says which workspace acts for which firm.

| Who | May link | May unlink |
|---|---|---|
| An owner or admin of the workspace who is a member of the firm | Their own firm | Yes |
| An owner or admin of the workspace who isn't a member | No | Yes |
| A plain member of the workspace | No | No |
| A Mynt admin | Any firm, to any workspace | Yes |

Unlinking deletes nothing. The workspace's owners and admins stop keeping the entity's records through it, and the entity's own members still read them.

The tools are `list_workspace_entities`, `link_workspace_entity` and `unlink_workspace_entity`. Any member of a workspace sees which entities it is linked to; what is inside each one is only for those who may read it. Linking and unlinking are audited in the security class.

## Who reads and writes an entity's records

| Who | The drive | The secretarial calendar |
|---|---|---|
| Members of the entity (accounts whose firm it is) | Read, and get download links | Read |
| Owners and admins of a workspace linked to the entity | Read and write: upload, rename, move, delete, restore, share, change details | Read and write |
| A Mynt admin | Read every entity's drive; the only one who deletes a document for good | Read every entity's calendar |
| A licence provider sponsoring one of the entity's products (an approved sponsorship) | Only the folders the entity shares with sponsors, and what's under them | Nothing |
| Anyone else, including plain members of a linked workspace who aren't in the firm | Nothing: Mynt says the entity doesn't exist | Nothing |

An owner or admin of an archived workspace no longer writes through it. Every change, every share and every download link is audited with the entity's id. `list_entity_drive_activity` shows that trail, newest first, to readers of the entity.

## The drive

Each entity's drive is a folder tree, like a shared drive. It is made the first time the entity is linked or opened, with these folders (from `core/schemas/entity-drive/document-types.json`):

- Corporate & formation
- Governance (board, minutes, resolutions)
- Statutory registers
- Licences & regulator
- Policies
- Audits
- Other

The default folders are made once. A default folder someone deleted stays deleted.

**Documents.** Each document has a name in its folder, a document type, an effective date, an expiry date, the secretarial obligation it evidences, and who uploaded each version and when. The document types are a fixed list Mynt owns, in the same JSON file: certificate of incorporation or formation, articles or bylaws, operating agreement, certificate of good standing, registered agent notice, annual report filing, tax filing, board resolution, minutes, shareholder resolution, the registers of directors and officers, shareholders and beneficial owners, licence certificate, regulator correspondence, policy, audit report, auditor engagement, financial statements, contract, and other. `list_entity_document_types` returns it. A document type says what a file is, never what the law requires of it.

**Versions.** Uploading a file with the same name into the same folder (ignoring case) adds a version. The old versions are kept and can each be downloaded. The new version keeps the document's details unless the upload gives new ones.

**Expiry.** A document is expired once its expiry date has passed, and expiring within 30 days of it.

**Search and filters.** `list_entity_documents` browses one folder at a time, with its breadcrumb. With `query`, `document_type` or `expiry` it searches the whole drive instead, and each document comes with its folder's path.

**Rename and move.** A document keeps its file type when renamed. Documents and folders move only within the same entity's drive, and a folder never moves inside itself.

**Delete.** Deleting is soft and needs `confirm: true`. The document, or the folder with everything in it, stays with every version, who deleted it, when and why, and can be restored with `restore_entity_drive_item`. A deleted document gets no download links, except for a Mynt admin. Only a Mynt admin deletes a document for good, with `purge_entity_document` and a reason: its stored bytes are removed and its record stays, so the trail still makes sense.

**Sharing with sponsors.** Each folder has a "shared with sponsors" switch (`share_entity_folder`). When it is on, the licence providers sponsoring the entity's products read that folder and everything under it, and nothing else. Each change is audited with the sponsors who could read it then.

The tools: `get_entity_overview`, `list_entity_documents`, `get_entity_document`, `create_entity_folder`, `rename_entity_drive_item`, `move_entity_drive_item`, `delete_entity_drive_item`, `restore_entity_drive_item`, `purge_entity_document`, `update_entity_document`, `share_entity_folder`, `request_entity_document_upload`, `complete_entity_document_upload`, `get_entity_document_link`, `list_entity_drive_activity` and `list_entity_document_types`.

### Uploading and downloading

Files never pass through the MCP connection.

1. `request_entity_document_upload` checks the name's file type and the declared size, and returns a link that stores one object. The link takes an HTTP `PUT` of exactly the file's bytes, with the `Content-Type` it names, and works for `ENTITY_DOCS_LINK_MINUTES`.
2. The caller `PUT`s the file to the link. Mynt Studio does this from its own server.
3. `complete_entity_document_upload` checks, on Mynt's own server, what arrived: its size is within the limit and the one declared, its first bytes match its file type (a `.pdf` starts `%PDF`, a `.png` with the PNG signature, and so on), its sha256 is taken, and it is scanned for malware when the server has a scanner. Only then is the document, or its new version, recorded. A file that fails a check is removed from the bucket, not recorded, and audited as `entity_document_rejected` with the reason.

`get_entity_document_link` returns a link that reads one version of one document and stops working within `ENTITY_DOCS_LINK_MINUTES`. `inline` opens it in a browser (the Studio's preview of PDFs and images), and `attachment` downloads it. The document's name and type are signed into the link, so they can't be changed. Each link is audited.

An upload whose link expired without being completed is swept: its object, if anything arrived, is deleted.

### Storage

Entity documents are kept on S3-compatible object storage, in a bucket of their own (`ENTITY_DOCS_BUCKET`), reached with an access key of their own: two keys in the key vault, **Entity documents access key id** (`ENTITY_DOCS_ACCESS_KEY_ID`) and **Entity documents secret access key** (`ENTITY_DOCS_SECRET_ACCESS_KEY`). The image store's access key is never used for documents, and the documents' key is never used for images, so each key reaches one bucket.

The store's address and region are `ENTITY_DOCS_ENDPOINT` and `ENTITY_DOCS_REGION`. Both are optional: when one isn't set, the image store's (`IMAGE_STORE_ENDPOINT`, `IMAGE_STORE_REGION`) is used, because the same object storage account is the common case. The keys never fall back. Until the bucket and both keys are set (and an address, the documents' own or the image store's), nothing can be uploaded, and every answer names exactly what is missing, such as `ENTITY_DOCS_ACCESS_KEY_ID, ENTITY_DOCS_SECRET_ACCESS_KEY must be set`.

Every object's key is made by Mynt from database ids, never from a name someone typed: `entities/<entity id>/files/<file id>/v<version>-<upload id>`. Before any link is made, Mynt checks that the key is under the entity's own prefix. So a link reads (or, for an upload, writes) one object of one entity, and a document is never reachable from another entity or from a workspace not linked to it. The access key stays on Mynt's server.

**What the operator provisions.**

1. One private bucket, used for nothing else and without public access.
2. An API token (an access key) scoped to only that bucket, with Object Read & Write permission. On storage that issues S3 credentials for a token, it comes as an access key id and a secret access key.
3. In Mynt Studio, Platform settings, Key vault: those two values as **Entity documents access key id** and **Entity documents secret access key**. Each takes effect at once.
4. In Platform settings, Operational settings: the bucket's name as `ENTITY_DOCS_BUCKET`. `ENTITY_DOCS_ENDPOINT` (the storage's S3-compatible https address, without the bucket) and `ENTITY_DOCS_REGION` are optional: set them only when the bucket isn't on the image store's storage, or its region differs.

No CORS rule is needed, because Mynt Studio uploads from its own server.

### Malware scanning

Mynt scans uploads with ClamAV, which is free and open source, when the server has it. To turn it on, on the server that runs Mynt:

1. Install ClamAV's daemon and its signature updater from the operating system's packages (on Debian or Ubuntu, `clamav-daemon` and `clamav-freshclam`).
2. Let it start, and let `freshclam` download the signatures.
3. Set `ENTITY_DOCS_SCANNER` to the daemon's local socket, such as `clamd:/run/clamav/clamd.ctl`, or to a loopback port it listens on, such as `clamd:127.0.0.1:3310`.

The daemon needs about 1 GB of memory for its signatures. When `ENTITY_DOCS_SCANNER` isn't set, every version is recorded as `not_scanned`, and the Studio says "Not scanned" plainly. A scan that finds something removes the file and records nothing. A scan that fails (the daemon is down) records the version as `scan_failed`, and says so.

### Settings

| Setting | Default | What it does |
|---|---|---|
| `ENTITY_DOCS_ENDPOINT` | Not set: the image store's address | The documents store's https address, without a path or the bucket |
| `ENTITY_DOCS_BUCKET` | Not set | The bucket entity documents are kept in |
| `ENTITY_DOCS_REGION` | Not set: the image store's region | The region requests to the documents store are signed for |
| `ENTITY_DOCS_MAX_MB` | 25 | The largest one version may be, from 1 to 200 MB |
| `ENTITY_DOCS_TYPES` | `pdf,png,jpg,jpeg,docx,xlsx,csv,txt` | The file types a document may be; only these eight are known |
| `ENTITY_DOCS_LINK_MINUTES` | 5 | How long an upload or download link works, from 1 to 15 minutes |
| `ENTITY_DOCS_SCANNER` | Not set | The ClamAV daemon uploads are scanned by; not set means not scanned |

All seven are operational settings: an admin sets them in Platform settings, Operational settings, and each applies from its next use. The access key is not a setting: its two values are in the key vault (`ENTITY_DOCS_ACCESS_KEY_ID`, `ENTITY_DOCS_SECRET_ACCESS_KEY`), see [The key vault](platform-admin.md#the-key-vault). See [Operational settings](platform-admin.md#operational-settings).

## Secretarial obligations

The secretarial calendar is the corporate housekeeping of a registered company: annual reports and franchise taxes to its state of incorporation, its registered agent, board and shareholder meetings and their minutes, its statutory registers, beneficial-ownership reporting where it applies, appointing its auditor, and renewing a licence as a corporate event.

**Separate from product compliance.** The calendar is not the compliance of the entity's financial products. That stays where it is and never reads the calendar or the drive: the regulatory model and its licence registers (see [the regulatory model](platform-admin.md#the-regulatory-model)), licences and sponsorships, the workspace's product obligations (`get_workspace_obligations`), disclosures, promotion checks and agreement audits. In the Studio, an entity's page has the Secretarial tab, and a product's Compliance tab keeps only the product's compliance.

**Overdue never blocks promotion.** An overdue secretarial obligation shows in the workspace's attention list and in `ops_status`, and never blocks a product's or an app's promotion. This is a decision for now, and a later one can change it.

### Types and instances

Mynt states no statutory facts. The calendar has two layers:

- **Types** come from a catalogue Mynt owns: `core/schemas/entity-drive/secretarial-obligation-types.json`. It is seeded with a small set of generic templates, and admins extend it with `add_secretarial_obligation_type` (and retire their own with `retire_secretarial_obligation_type`). A type names no state, statute, fee or deadline. Each has a name, a description, a category and its usual frequency.
- **An entity's obligations** are instances of a type, with the entity's own facts: the authority, the jurisdiction, how often, its due-date rule in its own words, the real next due date, and who's responsible (a member of the entity, or an owner or admin of a workspace linked to it). The entity fills these in from its own advisers.

The seed types:

| Type | Usual frequency | What the entity fills in |
|---|---|---|
| Annual report to the state of incorporation | Annual | The state, the office, the due-date rule and dates |
| Franchise or privilege tax to the state of incorporation | Annual | Whether it applies, the tax authority, the due-date rule and dates |
| Report or renewal in a state the entity is registered to do business in | Annual | One obligation per state, with each state's facts |
| Keep a registered agent and registered office | Annual | The state, when it reviews this |
| Board meeting | Quarterly | How often its governing documents call for one |
| Shareholder or member meeting | Annual | Whether and when one is required |
| Minutes and resolutions kept up to date | As needed | Its own practice |
| Statutory registers kept up to date | As needed | Which registers it keeps |
| Beneficial-ownership reporting, where applicable | As needed | Whether it applies at all, to whom and when; otherwise mark it not applicable |
| Appoint or re-appoint the auditor | Annual | Whether it has or needs one |
| Approve the annual financial statements | Annual | Where they are filed |
| Licence or registration renewal (as a corporate event) | Annual | The regulator and dates; the licence itself stays under Licences |
| Other secretarial obligation | As needed | Everything |

The frequencies are `once`, `monthly`, `quarterly`, `semiannual`, `annual`, `biennial` and `as_needed`.

### Status

Each obligation's status is worked out from its row every time, never stored:

| Status | When |
|---|---|
| Not applicable | The entity marked it so |
| Overdue | Its next due date has passed |
| Due | Its next due date is within 30 days |
| Done | It has no next due date and has been done |
| Upcoming | Anything else, including one with no due date filled in yet |

**Marking it done.** `mark_secretarial_obligation_done` records the day it was done, the evidence (documents in the same entity's drive; each one not linked to an obligation yet gets linked to this one) and a note. The next due date moves on by the frequency, from the date it was due, to the first one after the day it was done. A month-end date stays at the month's end. `next_due` sets it instead. A once or as-needed obligation has no next due date after that, and shows as Done.

The tools are `list_secretarial_obligation_types`, `list_secretarial_obligations`, `add_secretarial_obligation`, `update_secretarial_obligation` (which also marks one not applicable or retires it) and `mark_secretarial_obligation_done`. Every change is audited in the workspace class, with the entity's id.

### Where overdue obligations show

- **The workspace's attention list** (`get_workspace_attention`): an obligation overdue is high, and one due within 30 days is medium, for whoever reads the entity (its members, and the workspace's owners and admins). Each item links to the entity's Secretarial tab.
- **`ops_status`**: the number overdue across Mynt and the entities they're at, in its `secretarial` section and its attention list. Its `entity_documents` section says whether storage is set up, whether uploads are scanned, how many entities are linked and documents kept, and how many uploads Mynt's checks refused lately.

## In Mynt Studio

Workspace Settings has an **Entities** tab, and each entity opens on its own page with four tabs: Documents, Secretarial, Licences and Members. The platform admin's Regulated firms page shows each firm's drive and its secretarial status. See [Settings](studio.md#settings) and [Entities](studio.md#entities).
