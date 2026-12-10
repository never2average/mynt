# Platform administration

This file covers what a Mynt admin does: the platform admin in Mynt Studio, invitations, firms and licence review, the regulatory model, take rates, oversight, the governance desk and the connector. It ends with two step-by-step guides. It is for Mynt admins.

See also: [Roles and tools](roles-and-tools.md), [Firms, licences and licence providers](licence-providers.md), [Risk](risk.md), [Agreements](agreements.md), [Running Mynt](operations.md).

Mynt admins own Mynt's reference data and its list of who may sign in. Every admin action lands in the audit log with the name of who did it.

## The platform admin in Studio

Mynt Studio has a platform admin at `/platform` for Mynt's own staff. It covers all workspaces and firms, and nothing in it is scoped to a workspace.

Mynt admins have no access to end customers' data. Mynt is the platform, not the regulated firm or the app that holds the customer relationship, so the platform admin has no Customers section, page or tab, and no admin tool lists or reads an end customer's records or events. The customer tools (`list_customers`, `list_customer_activity`, `get_customer`) and the money ledger (`list_money_movements`) refuse an admin like any outsider unless the admin is, in their own right, a party to those customers (see [Who reads it](runtime-api.md#who-reads-it)). Only counts with no customer in them reach the platform admin, such as `ops_status`'s readings and the "live customer data" that refuses [removing an app](#when-removal-is-refused).

### Who sees it

- Only accounts Mynt says hold the `admin` role get a Platform admin badge above their name at the foot of Studio's sidebar. The role is read from `whoami`, never from a list in Studio's settings.
- `/platform` needs sign-in like every Studio page. It is a 404 for everyone else, as are its routes (`/api/admin/*`).

### Layout

The platform admin has its own layout, not Studio's.

- Its sidebar is titled "Mynt platform admin" and lists nine sections, each at its own address. There is no workspace switcher and there are no app folders.
- The labelled Back to Studio at the foot of the sidebar returns to Studio.
- The header has the section's name, a search box ("Search...", Cmd+K) that opens the command bar, which searches the platform admin and asks its Ask AI, a Docs button and the theme switcher. On the Overview it also has Invite person. There is no scope tag.

| Section | Address |
| --- | --- |
| Overview | `/platform` |
| Workspaces | `/platform/workspaces` |
| Regulated firms | `/platform/firms` |
| Vendors | `/platform/vendors` |
| Audit trails | `/platform/audit` |
| Risk models | `/platform/risk-models` |
| Risk register | `/platform/risk-register` |
| Agent benchmarks | `/platform/benchmarks` |
| Platform settings | `/platform/settings` |

An opened workspace, firm, audit entry, risk model, risk or benchmark run is `/platform/<section>/<id>`.

There are no Apps, People, Products or Licences sections. People are managed on each firm's and each workspace's Members tab, and a firm's products are its page's Products tab. `/platform/apps`, `/platform/people` and `/platform/products`, and anything under them, are 404s. Licences are reviewed on the Regulated firms section's Licences tab and on each firm's page.

### How it changes things

Each section only shows. Every change opens a sheet, from a labelled button in the toolbar or on a card, or from a labelled item of a row's actions menu. Each one calls an admin tool through a separate allow-list (`ADMIN_TOOLS` in `platform/studio/lib/studio-tools.ts`) that only an admin's session can use. The chat and every other page can't call these tools.

### Its tables

Every table in the platform admin is laid out the same way (`platform/studio/components/admin-kit.tsx`):

- **It fits the page.** The table is as wide as the page with the sidebar open or collapsed, and never scrolls sideways on a desktop window. On a narrow page the least important columns give way first; what they said is still in the row's details. Only a window too narrow for the columns that remain scrolls the table sideways.
- **It is a box of a fixed height, and its rows scroll inside it.** The page itself doesn't scroll. The header, the tabs, the toolbar and the pager stay where they are, and the table takes exactly the height left between them, whatever the window's size. When a page has more rows than fit (the pager moves through them 25 at a time), the rows scroll inside the box and the header row stays at its top. When they fit, nothing scrolls. A detail page's tab is the same box under its card and tabs. Three cases differ. The box is never shorter than a header row and six rows: in a window too short for that, the page scrolls as well. A table inside a side sheet has no box: the sheet scrolls. The Overview is cards, not a list, and its page scrolls.
- **A row is short.** It holds what someone scans for: a short name, a status, one or two key facts. Each cell is one line, cut short with its full text shown on hover. Ids are in monospace and short (a setting's key, a fingerprint's 8 characters).
- **A click on a row opens its details.** That is the row's own page where it has one (a workspace, a firm, a risk, a risk model, a benchmark run, a production review, an audit entry). Otherwise it is a side sheet: a short title, the row's status in a line, its facts as a two-column list, its long text (what it's for, notes, reasons) in readable lines, and the row's actions again as labelled buttons at the bottom.
- **A row's actions are one menu.** The "more" button (⋯) at the end of the row is named "Actions for" and the row's name, and opens by a click or the keyboard (Enter, Space or the down arrow). Each item is a label that says what it does (**Replace key**, **Review risk**, **Verify licence**). **View details** or **Open** comes first. Destructive items come last, apart and in red. Every item opens the same sheet or confirmation its button used to. A row with nothing to do or open has no menu. A row that can't be changed here says "Read-only" beside its status, and its details say why.
- **The toolbar's buttons stay labelled buttons:** Filters, Import, Export CSV and the tab's own action (**Add risk**, **Start run**, **Register regulated firm**). Export CSV still has every column, including the ones the table no longer shows.

### Old addresses

| Old address | Goes to |
| --- | --- |
| `/admin?tab=<section>&id=<id>` | `/platform/<section>/<id>` |
| `/admin` with a section it no longer has (apps, people, products) | `/platform` |
| `/platform/risks` and `/admin?tab=risks` (the old Security & risk) | `/platform/risk-register` |
| `/platform/licences`, anything under it, and `/admin?tab=licences` (the old Licences section) | `/platform/firms?tab=licences` |
| `/settings?tab=esign` | `/platform/settings` |

### Overview

Overview shows `ops_status`:

- what needs attention first;
- this month's spend per agent, shown as "Not measured" where this server runs no such agent, never $0;
- failures and stuck runs;
- the hosting, vendors, Solana, product health, covenants, workspaces, agreements and backups readings.

Its header has Invite person: an email, then what they join (a regulated firm or a team workspace, found by typing its name), then their role there. It does exactly what that firm's or workspace's Invite member does.

### Workspaces section

Workspaces lists every workspace with its owner, members, apps, status and creation date (`list_all_workspaces`). The status is active, archived, or frozen because its organization is missing.

Open shows one workspace (`admin_get_workspace`) with Invite member on its card, then the tabs Members, Apps (read-only) and Activity.

Members lists its members ("Signed in") and its open invitations ("Invited, not yet signed in"). Each has its role (owner, admin or member), and in its actions menu Change role and Remove from workspace. For an invitation, the menu has Withdraw invitation instead.

These run `admin_invite_workspace_member`, `admin_change_workspace_member_role`, `admin_remove_workspace_member` and `admin_revoke_workspace_invite`. They apply the workspace's own rules exactly as its owners' tools do:

- the identity provider's organization is invited, changed or left the same way;
- a workspace never loses its last owner;
- someone removed loses its apps and builds at once.

Renaming, archiving and relinking stay with the workspace's owners. See [Mynt admins on any workspace](workspaces-and-sign-in.md#mynt-admins-on-any-workspace).

### Regulated firms section

Regulated firms (`/platform/firms`) has two tabs in the page:

| Tab | Address | Shows |
| --- | --- | --- |
| **Regulated firms** | `/platform/firms` or `/platform/firms?tab=firms` | Every firm, with Register regulated firm |
| **Licences** | `/platform/firms?tab=licences` | Every licence firms registered, for review |

**Regulated firms** lists every firm (`list_entities`), each typed in words by its members' roles: licence provider, vendor, liquidity provider, innovator. A firm that is only a vendor is listed here too, as Vendor; its onboarding is under Vendors, on the Vendor firms tab. The Onboarding column says how far a licence provider's firm is towards sponsoring ("5 of 7 steps done"), from `get_regulated_firm_onboarding` with `all_firms`; its next step ("Next: Roster filled for your licences") shows on hover and on the firm's Onboarding tab. On a narrow page the Members, Licences, Country and Created columns give way; they stay in Export CSV. A firm that isn't a licence provider's says so. The Awaiting review column counts the firm's licences waiting for review, and says "Not available" when Mynt's answer doesn't say, never 0. Register regulated firm runs `register_firm`. Firms are only ever added by hand.

**Licences** lists every licence firms registered, opening on the ones waiting for review (`list_license_reviews`), with the count in each review status, filters and Export CSV. The Firm column links to the firm's page. A click on a row opens the licence's details: every field and the review note. Its actions, in the row's actions menu and at the foot of its details, are Verify licence, Reject licence and Suspend licence (`review_license`). A rejection or suspension needs a reason.

A firm's page has Invite member, Set firm status (`set_entity_status`) and Run checks, then the tabs Members, Licences, Offerings, Products, Onboarding, Checks, Documents and Secretarial.

Its card shows the real-company check: the latest result in words (Passed, Not passed, Not run yet, or Not known when the registers couldn't be reached), when it was last checked, the rule, and what is missing. Run checks runs `run_firm_checks` and says each register's answer, whether the firm now passes, and how many products it sponsors drifted.

**Members** lists the firm's people (name, email, roles, status), each with Change role and Remove from firm in its actions menu.

- The roles offered are the firm's own: what its members are. Mynt's admin role is never one.
- Invite member runs `invite_user` with the role picked added to any roles the person already has (read with `list_whitelist`), then `add_entity_member`. Someone who hasn't signed in yet has no account to add: they are allowed in, shown in the tab as "Invited, not yet signed in", and join the firm when they first sign in. Remove on that row cancels it.
- Change role sets their roles for the firm to exactly the ones picked and keeps every other role they hold (Mynt admin, user). It says what it adds and removes.
- Remove (`remove_entity_member`, confirmed by typing their email) takes them out of the firm. A licence provider loses its standing there, the firm's members are told, and their sign-in and roles stay.

**Licences** lists the firm's licences with the same Verify licence, Reject licence and Suspend licence, so a licence can be reviewed beside the firm's members and products. `/platform/firms/<id>?tab=licences` opens on it.

**Products** lists the products the firm owns or sponsors (`list_all_products`): line, region, stage, status, whether it is archived, and its sponsors. It is read-only. `/platform/firms/<id>?tab=products` opens on it.

**Onboarding** lists the firm's checklist towards sponsoring (`get_regulated_firm_onboarding` with `entity_id`): each step, its status in words, where it stands and who does it. `/platform/firms/<id>?tab=onboarding` opens on it.

**Documents** is the firm's document drive, read-only: the same folder browser as an entity's page in Settings (breadcrumb, folders, documents with their type, dates, size and version), its search and filters, and a short-lived link to open or download each document (`list_entity_documents`, `get_entity_document_link`). A Mynt admin reads every firm's drive. `/platform/firms/<id>?tab=documents` opens on it. See [Legal entities](entities.md).

**Secretarial** is the firm's secretarial calendar, read-only, with its totals by status (overdue, due, upcoming, done, not applicable) above it (`list_secretarial_obligations`). It is the firm's corporate housekeeping, not its products' compliance. `/platform/firms/<id>?tab=secretarial` opens on it.

**Checks** lists every answer the public registers gave about the firm, newest first: when, the register, the result, any note, and whether an admin ran it or it was Mynt's monthly re-check. `/platform/firms/<id>?tab=checks` opens on it.

What a firm keeps to itself, such as its encrypted health books and its signatures, isn't shown. Mynt admins can't read or co-sign them.

### Vendors section

Vendors shows:

- the service types per region (`list_service_types`), with Add service type. That runs `define_service_type` for a new key only: Studio never replaces a service type, and the advanced fields stay with the Model Context Protocol (MCP) tool;
- every offering whatever its status, with its last conformance result (`list_vendor_offerings` with `include_unlisted`), and, in each row's actions menu, Suspend offering or Reinstate offering (`suspend_vendor_offering`);
- a Vendor firms tab with each firm's onboarding progress (`get_vendor_onboarding` with `all_firms`);
- a Requested service types tab: the service types builders and vendors asked for (`list_service_type_requests`), as a table (Requested, Name, Region, Firm, Requested by, Status). A row opens the request with what it does and its example input and output. Its two actions are in the row's actions menu and in the request's sheet. **Define from request** opens Add service type prefilled with the name, region, description and schemas inferred from the examples, for the admin to finish (the consent purpose is theirs to fill), and submits `define_service_type` with `from_request`. **Decline** takes a reason (`decline_service_type_request`). See [Asking for a service type](services.md#asking-for-a-service-type).

See [Vendors and the marketplace](vendors-and-marketplace.md).

### Audit trails section

Audit trails has two tabs, the tab in the address: **Audit log** (the default) and **Production reviews** (`/platform/audit?tab=reviews`).

The audit log is Mynt's audit log across every workspace and firm: `audit_log`, its newest 500 entries, each with its class (`security`, `financial`, `obligations` or `workspace`).

`audit_log` takes no filters and no cursor. So the section searches, filters and pages those 500 in Studio, and says so when there may be more.

- **Filters:** action, class, actor, workspace, firm and target type (read from the action, as the log doesn't record it), plus a date range with quick choices: Today, Last 7 days, Last week, Last 30 days, Last month, This month, Year to date, This year, Last year.
- **Table:** When, Action (in words), Class, Actor ("Mynt" for the system), Workspace / Firm (by name) and Target. An entry's details are on its page and in Export CSV, and the search still covers them.
- **Export CSV** downloads what is shown. Import is disabled, with its reason.
- **A row** (a click, or Open in its actions menu) opens `/platform/audit/<id>`: its metadata card, then Details and Related.
  - Details shows every detail as a table. Secrets are never in the audit log, and any detail named like one is shown as "Hidden".
  - Related shows other entries about the same target, newest 50.

**Production reviews** lists every workspace's [production code reviews](apps-and-builds.md#the-production-code-review), newest first (`list_production_reviews`, the newest 300). It sits here because each review, and each exception to one, is a record of what Mynt checked before a build went live.

- **Filters:** status and workspace, with search by app, workspace, build or who started it.
- **Table:** Workspace, App or service, Build, Status, Findings by severity, Cost and When. Coverage, time and who started it are on the review's page and in Export CSV. A figure Mynt didn't measure says "Not measured". A build with an exception says "Exception" beside its status, with the note on hover.
- **Export CSV** downloads what is shown.
- **A row** (a click, or Open in its actions menu) opens `/platform/audit/<review id>?tab=reviews`: its metadata card (status, findings, cost, time, limits, model, who started it, the commit, the exception if one is recorded, and the reason and next step when it isn't complete), then **Findings** and **Coverage**, each a table.
- **Stop review** (a review in progress), a labelled button on the review's card, opens a sheet and ends it; what it found and spent is kept.
- **Record exception** (a review that ended without completing, with no critical or high finding), on the review's card too, opens a sheet with a required reason of at least 20 characters. It calls `waive_production_review`: the build may then go to Production without a complete review. Mynt refuses it for an admin who is a member of the app's workspace. See [An exception for one build](apps-and-builds.md#an-exception-for-one-build).

Its route is `GET /api/admin/audit`, which takes only `limit` (1 to 500).

### Risk models and Risk register sections

Risk models (`/platform/risk-models`) and Risk register (`/platform/risk-register`) share the same seven tabs, one per risk area, chosen with `?tab=<area>`.

| Tab | Area in the address |
| --- | --- |
| Financial risk | `financial` |
| Compliance risk | `compliance` |
| Third-party risk | `third_party` |
| Operations risk | `operations` |
| Business process risk | `business_process` |
| Technology risk | `technology` |
| Regulated product risk | `regulated_product` |

See [Risk areas](risk.md#risk-areas) for the areas and how the older categories map to them.

**Risk models** is one table on each tab, under the list toolbar: search, Filters, Import (off until Mynt's next update), Export CSV and Add risk model. It lists Mynt's own risk models in the tab's area (`list_risk_models`): name, status in words, health in words, owner and next validation due ("overdue" when it has passed). The version, when it was last validated and how many risks link to it are on the model's page and in Export CSV.

- Health is "Healthy", "Validation overdue", "Last validation failed" or "No validation yet", and "Retired" for a retired model (see [Risk models](risk.md#risk-models)).
- Add risk model runs `add_risk_model`. Inputs, outputs and thresholds are typed as JSON lists.
- A row (a click, or Open in its actions menu) opens `/platform/risk-models/<id>`. Its metadata card holds the facts Status, Health, Risk area, Owner, Version, Last validated, Next validation due and Linked risks, in that order.
- Under the card are four tabs, each a table: Definition (four tables: the purpose and method, the inputs, the outputs and the thresholds), Validations, Linked risks and Versions.
- Linked risks lists the risks on registers that link to the model: Risk (opening the risk's page), Source, Residual, Status and Review by. Its labelled Link risk links one of Mynt's own risks to the model (`link_risk`). An app's or a product's risk is linked by its keeper.
- The card's actions are Edit model (`update_risk_model`: a change to what the model is makes a new version, and the old one is kept), Record validation (`validate_risk_model`) and Retire model (`retire_risk_model`, with a reason).
- On the Regulated product risk tab the same table also holds, read-only, the risk models financial products declare in their definitions (`admin_list_product_risk_models`). That tab's table has one more column, Source ("Mynt model", or "Product: <name> (<firm>)" linked to the firm's Products tab). Filters can narrow it to Mynt models or Product models. A product's row has no status, owner or validation on Mynt, and says so in words. A click on it opens its details, with its type; its actions menu also has **Open the firm's products**.
- What Mynt can't answer is one row in the table: "Not available." with why.
- Models overdue for validation count in `ops_status`, and so do models that aren't healthy.

**Risk register** is one table on each tab, under the list toolbar: search, Filters, Import (off until Mynt's next update), Export CSV and Add risk. There are no sections: every risk item of the area is a row, 25 to a page, and the Source column says where it comes from.

| Source | What the rows are |
| --- | --- |
| Mynt | Mynt's own risk register in that area: risks on the `platform` subject, `subject_id` `mynt`, kept and read by Mynt admins only |
| App: `<name>` or Product: `<name>` | The open risks in that area on apps' and products' own registers (`admin_list_risks` with `risk_area`). Read-only; the name links to the app's workspace page or the product's firm page |
| Signal: `<name>` | What the area's signals say needs attention, one row each |

Its columns:

| Column | What it shows |
| --- | --- |
| Risk | The risk's title. For a signal, what needs attention |
| Source | As above |
| Residual | The residual score with its level in words; "overridden" when the keeper set it, "same as inherent" while the control isn't assessed. "Not scored" for a signal |
| Owner | The risk's owner, or "Not assigned". "Mynt" for a signal. It gives way on a narrow page |
| Status | In words: the register's status for a risk. "Needs attention", "Clear" or "Not available" for a signal |
| Review by / When | A risk's review date ("overdue" when it has passed). For a signal, when it was observed, or "Not recorded". It gives way on a narrow page |
| The row's actions menu | Open, View details, and Review risk too on Mynt's rows. View details alone on a signal |

The rest of a risk item is in its details (View details, or a click on a signal's row) and in Export CSV:

| In the details | What it shows |
| --- | --- |
| Category | The risk's category, or the signal's kind |
| Inherent | Likelihood × impact with its level in words. "Not scored" for a signal |
| Control | How well the risk's controls work, in words, or "Not assessed". "Not scored" for a signal |
| Detail | The mitigation, or the signal's detail, in full |

- The rows come in this order: Mynt's risks by residual score, highest first, then apps' and products' the same way, then the signals, with what needs attention first.
- Search covers the risk, its source and its detail. Filters narrow the table by source (Mynt, Apps and products, Signals), by status and by residual level. Unassigned shows Mynt's own risks with no area yet instead of the tab's rows.
- A click on a risk's row, or Open in its actions menu, goes to the risk's page, `/platform/risk-register/<id>`: [the risk's detail](risk.md#a-risks-detail). Mynt's own risks are kept there. An app's or a product's risk is read-only there.
- Review risk is in the actions menu of Mynt's rows. It opens the review sheet, which can change the risk's area. Add risk starts on the tab's area; a platform risk always has one.
- A signal that is measured and clear is one row with the status "Clear". A signal Mynt doesn't measure is one row with the status "Not available" and the reason in its details. Neither is ever left out or shown as 0. The same holds for Mynt's register and for the apps' and products' risks when Mynt can't read them.
- Overdue reviews of platform risks count in `ops_status` with the apps' and products'.

The signals on each tab:

| Area | Signals (the name in Source) |
| --- | --- |
| Financial | Pool flag: flags on liquidity and treasury pools |
| Compliance | Missing program agreement: production apps without their signed program agreements. Overdue agreement audit: oversight audits past their due date |
| Third-party | Vendor conformance: conformance runs that failed |
| Operations | Agent/hosting failure: failed and stuck runs, machines and apps |
| Business process | Covenant: products paused and open breaches. Drifted product |
| Regulated product | Covenant, Product health and Drifted product |
| Technology | Security event: `audit_log` entries of class security in the last 30 days. Backup: the server's last backup run, off-site copy and restore test, as one row |

The signals come from `ops_status`, so they show what it reports and no more:

- It counts an app's missing program agreements and the overdue audits, without naming the sponsor, the product or the audit.
- It names a failed conformance run's service, not its vendor.
- Where it has only a line for an operations area, and no list of runs behind it, the row's When is "Not recorded".
- The Backup row is "Clear" when the last run succeeded and nothing failed. It is "Needs attention" when the run, the off-site upload or the restore test failed, or when the last run's result isn't recorded.

Drifted products are not available until `ops_status` counts them across firms.

The register's routes are `GET /api/admin/risks?area=<area>` and `POST /api/admin/risks`. One risk's are `GET` and `POST /api/admin/risks/<riskId>`.

### Agent benchmarks section

Agent benchmarks (`/platform/benchmarks`) is where a Mynt admin measures the hosted agents. What a run does, how it is scored and capped, and the regression gate are in [Agent benchmarks](benchmarks.md).

The page has three tabs, each one table, with a search box and **Start run** above it. A figure nothing measured reads "Not measured" with the reason.

| Tab | Shows |
| --- | --- |
| Runs | The runs, newest first: the run's label, the agent, its status, tasks passed out of tasks scored, the pass rate, cost against the cap and when it started. Infrastructure failures and the model are on the run's page and in Export CSV |
| Task sets | Each agent's set: how many tasks, what the whole set could cost at most ("Not measured" where it isn't), and whether a run could start now (Yes or No). A click on a row opens the set's details: how many tasks the cap covers in full, why a run can't start, the model, the per-task cap and what a run needs |
| Records | The benchmarks' own rows in the shared records: their account, its workspace, the app of each coding task, the stand-in firm and its draft products. This is the only place they are listed: no other list, count, search, Ask AI answer or the Marketplace shows them |

**Start run** opens a sheet: the agent; the set's ceiling against the cap; the set's tasks, each with a tick box (all ticked to begin with, with **Pick all** and **Pick none**); the cap in US dollars (required; the sheet shows the most it may be, `BENCHMARK_CAP_USD`); and a label. Under the cap the sheet says what that cap covers of the tasks picked, and says plainly when it can't cover even one task in full and what would. It asks for no repository: a product-desk run needs none. It says plainly that the run spends money. Starting calls `start_benchmark_run`; a refusal is shown in the sheet in Mynt's own words.

While an Ask AI run is going, its page must stay open: the page itself asks Studio to answer each question in turn, and shows one line saying which.

A run opens at `/platform/benchmarks/<id>`: a card with the run's facts (agent, task set, model, workspace folders' hashes, cap and what it has counted, why it stopped). Where the cap counted a task's whole budget because its cost couldn't be measured after work ran, the card says how much was measured and how much was reserved, not measured, and the Cost tab marks that task's budget the same way: a reservation is never shown as money spent, then four tabs, each a table.

| Tab | Shows |
| --- | --- |
| Tasks | Every task: outcome, the check that failed, cost, duration. A click on a row opens the task's details: Mynt's checks, why a task wasn't run, its cost by part and its budget |
| Failures | The tasks that failed, with the failure class (agent, infrastructure or harness) and Mynt's detail |
| Cost | Each task's cost, its parts where they were recorded, and its budget |
| Compare | This run against another run of the same agent, chosen from a list: each task's change, the deltas, and the regression gate's verdict |

A run that is going has **Stop run**, a labelled button on the run's card, which opens a sheet asking for the reason.

### Search and Ask AI

The header's search box (or Cmd+K, Ctrl+K) opens the command bar, as in Studio. With nothing typed it lists the platform admin's sections, then Studio's pages. Typing also finds every workspace and regulated firm by name, each shown under its section ("Workspaces › the workspace"), and the Licences tab under Regulated firms. Arrow keys move, Enter opens, Esc closes.

Type a question and **Ask AI** is the first result, as in Studio's search. It opens the same conversation panel: the question field pinned at the foot, follow-ups answered with the conversation so far, each answer under its steps (the model's thinking and each read) and with numbered citation chips and its sources. See [Ask AI](studio.md#ask-ai) for how the panel works.

A source here is the record a fact came from: a workspace's page, a firm's page (for its licences and its onboarding), a risk's page, and otherwise the section that holds the read.

It answers a Mynt admin's questions across all workspaces and firms: what needs attention in production, workspaces and their members, regulated firms with their onboarding and licence reviews, vendors with their services and onboarding, the audit trail, risks and risk models, and the platform's settings.

- **It is read-only.** It never changes anything. When something needs doing it names where to do it, for example "Regulated firms → Licences → Verify licence".
- **It answers only from what Mynt returns.** When Mynt doesn't measure something it says so, and never shows it as 0.
- **It never shows a secret.** Settings come back as names and non-secret values, e-signature as whether a key is set, and people as names, emails and roles.
- **Only Mynt admins reach it.** `/api/admin/ask` is a 404 for anyone else. Mynt checks the admin role again on every read.
- **Its limits are Studio's**, counted apart: 20 questions an hour, one at a time. Questions and answers are never logged.
- With no model configured the bar has no Ask AI entry, and search keeps working.

It calls Mynt as the signed-in admin through these reads only (`ADMIN_ASK_TOOLS` in `platform/studio/lib/admin-ask.ts`), each with the Admin area's strict arguments:

| Area | Reads |
|---|---|
| Production | `ops_status` |
| Workspaces | `list_all_workspaces`, `admin_get_workspace` |
| People | `list_whitelist` |
| Regulated firms | `list_entities`, `list_license_reviews`, `get_regulated_firm_onboarding` |
| Vendors | `list_service_types`, `list_vendor_offerings`, `get_vendor_onboarding` |
| Audit trail | `audit_log` |
| Risks | `admin_list_risks`, `list_risks` (Mynt's own register), `get_risk`, `list_risk_models`, `admin_list_product_risk_models` |
| Settings | `get_platform_settings`, `get_risk_grading`, `get_esign_settings`, `list_enclave_releases` |

### What the platform admin reads

The reads the platform admin added to Mynt (`core/src/platform-admin.ts`) are admin-only, read-only and paged: `list_all_workspaces`, `admin_get_workspace`, `list_all_apps`, `admin_get_app`, and `list_all_products`. None returns a preview link, key or token. The key vault's and the operational settings' tools are in [Platform settings](#platform-settings).

`audit_log` gives each entry its `class`, from `core/src/audit-classes.ts`, as `list_workspace_audit` does.

Studio doesn't use `list_all_apps`, `admin_get_app`, `remove_app` or `revoke_user`. They stay MCP admin tools.

Everything else Mynt admins do is done with the MCP tools: the regulatory model, mainnet program approvals, rails, the connector, ideas, take rates, opening public sign-up and removing a test app.

None of these reads an end customer. Mynt admins have no access to end customers' data (see [The platform admin in Studio](#the-platform-admin-in-studio)).

## Invitations

Mynt admins decide who may sign in. `invite_user` allows an email in with its roles, `revoke_user` takes it out, and `list_whitelist` lists everyone. `set_public_signup` opens or closes sign-up for consumers.

The list is kept in step with the identity provider's allowlist, and Mynt refuses any change that would remove the last admin.

See [Invite-only sign-in](workspaces-and-sign-in.md#invite-only-sign-in).

## Firms and licence review

The firms of licence providers, vendors and liquidity providers are added by hand by a Mynt admin, with `register_firm`. There is no firm directory. A builder registers the firm it acts for itself, with `create_entity`.

| Tool | Does |
| --- | --- |
| `register_firm` | Adds a legal entity, with no members yet |
| `add_entity_member`, `remove_entity_member` | Attach a person to a firm, or take them out. Someone whitelisted who hasn't signed in yet is kept as pending (`status: "pending_sign_in"`, `list_entities`' `pending_members`) and joins at their first sign-in; `remove_entity_member` or `revoke_user` cancels it. An email that isn't whitelisted is refused |
| `set_entity_status` | Records the firm's status from its company registry: `active`, `suspended`, `under_liquidation`, `dissolved` or `struck_off`. Every published product resting on it is re-checked, and drifted ones pause new sales |
| `list_entities` | Lists every firm with its members, licences, roster and Mynt's public checks on it |
| `run_firm_checks` | Runs Mynt's public checks that a firm is a real company |
| `get_regulated_firm_onboarding` | Reads a regulated firm's checklist towards sponsoring (`entity_id`), or every regulated firm's progress (`all_firms`) |
| `recover_firm_member` | The last resort when none of a firm's licence providers can accept a new one |
| `list_license_reviews` | Lists the licences firms registered, by review status (pending by default) |
| `review_license` | Verifies, rejects or suspends a licence, after checking it against the regulator's public register |

Only verified, in-date licences let a firm publish products or sponsor them.

See [Firms, licences and licence providers](licence-providers.md) for legal entities, [Firm checks](licence-providers.md#firm-checks) and how firm members are accepted and recovered.

## The regulatory model

The regulatory model is Mynt's record, per region, of who regulates what, which licences permit which actions, and the law behind them. Mynt admins keep it. Anyone, guests included, reads it with the catalogue tools (see [Tools everyone gets](roles-and-tools.md#tools-everyone-gets)).

### Regions

`define_region` says where products may be offered. Each region records:

- its regulators;
- its regulatory ecosystem: each regulator's remit, the key laws and bodies;
- the legal procedure for launching each product line there: licences, approvals, filings, timeline;
- the official sources.

Fields you leave out keep their values. `active: false` stops new products from using a region. Anyone reads the full picture with `get_region`.

### Regulated product types

`define_regulated_product_type` and `list_regulated_product_types` form, per region, a catalogue of the product types regulators supervise, kept apart from any single regulator.

- Each has a Mynt category, the actions that can be taken on it, and optionally its underlying and wrapper (see [Product lines, actions and primitives](products.md#product-lines-actions-and-primitives)).
- Regulators map onto it many to many. One product type, such as a sovereign gold bond, can be supervised by several regulators, each for its own subset of actions.
- A product type can't be removed, or lose an action, while a regulator still supervises it.

### Regulators and licence types

`define_regulator` records, per region, each regulator's scope and the licence types it grants.

- **Scope:** the regulated product types it supervises, by id, with the actions it covers; and the customer personas with their qualifications.
- **Licence types:** a licence grants specific actions on specific product types. A bare id grants everything its regulator supervises on it. So `find_licenses` returns only licences that permit the action.
- **Ids:** persona and licence ids belong to one regulator. They must start with `<regulator id>_` and can't be reused by another regulator in the region.

Each licence carries governance, risk and compliance (GRC) data:

- registers of obligations, reporting and disclosure filings, risks and controls;
- repositories of regulatory communications, enforcement actions, press releases, policies and risk models;
- the product types and customer segments it allows;
- mandatory internal and external stakeholders;
- how to apply.

Broken links inside a regulator are refused; looser links come back as warnings.

### Law

Law sits alongside in two branches.

| Branch | Tool | Covers |
| --- | --- | --- |
| Legislative | `define_legislation` | Acts, ordinances, rules, regulations, master directions, circulars, guidelines, notifications and orders, each with its issuer, the instrument it is made under (`parent_id`), status and effective date |
| Judiciary | `define_judgment` | Court and tribunal decisions, each with court and level, bench, holding, the legislation it interprets, and whether it is still good law |

Obligations and filings cite either kind by `legal_ref`.

`define_legal_instrument` is deprecated in favour of `define_legislation` and `define_judgment`. It files kind `judgment` under the judiciary and everything else under legislation.

### Reading the model

- `get_regulator` returns one regulator in full.
- `list_legal_instruments` returns both branches of law, filterable.
- `find_licenses` says which licence covers a category, action and persona.
- `test_product` names the covering licence, or warns when there is none.

### Removing entries

| Tool | Removes |
| --- | --- |
| `remove_regulator` | One regulator and its licences |
| `remove_legislation` | One legislative instrument |
| `remove_judgment` | One judgment |
| `remove_regulated_product_type` | One product type. Refused while any regulator still supervises it |
| `remove_legal_instrument` | Deprecated: use `remove_legislation` or `remove_judgment` |

### GRC data

Each licence's GRC holds two kinds of thing. The first is data the regulator requires or has identified:

- **obligations:** recurrence, criticality, how to comply, links to a risk, an owner and the law;
- **reporting, disclosure and filings:** category, frequency, due rule, form, channels, priority, the obligation it evidences;
- **risks:** impact, likelihood, how often controls over it must be tested;
- **regulatory communications, enforcement actions and press releases.**

Frequencies share one vocabulary: one_time, daily … annual, biennial, periodic, event_driven, continuous, on_demand. Free text is mapped onto it, and any detail that doesn't fit is kept in `frequency_note`.

Regulators' registers and repositories keep the schema they were defined with.

### GRC templates

The second kind is templates: schemas of schemas. Controls, policies, risk models, inspection history and inspection events aren't records. They teach licensees how to define their own.

Each template carries:

- `guidance` on what the regulator expects;
- the `legal_ref` behind it;
- kind-specific settings, such as a control's minimum test frequency, or a policy's review cadence and approver;
- a field schema licensees' records must follow.

Schemas start from Mynt's defaults:

- a control's type, test method, test frequency, test status and last test rating;
- a risk model's scoring methods, factors and thresholds;
- an inspection's type, outcome and findings by severity.

The regulator adds or overrides fields by key, each with its own guidance, or opts out of the defaults. Anyone reads a template's resolved schema with `get_template`, and the defaults with `list_template_defaults`.

### Product categories

`define_product_category` defines the categories products may carry, and the product lines each may be used in. A category can sit in several lines: `exchange_traded` sits in wealth and securitization. `active: false` retires a category for new products.

`recompute_product_derived` recomputes what Mynt stores on products after the model changes (see [What Mynt stores on each product](products.md#what-mynt-stores-on-each-product)).

## Take rates

Take rates are what Mynt earns on each product line. A Mynt admin sets them with `define_take_rate` and reads them with `list_take_rates`, which also names the lines that have none yet.

A rate is:

- a base percentage (`base_pct`);
- plus a percentage per workload point (`workload_pct`);
- kept between a floor (`min_pct`) and a cap (`max_pct`);
- applied to a `basis`, such as revenue or volume.

A product's workload score is a point per regulated component, plus a tenth of the average obligations, filings and controls of the licences that may provide it, plus a point for servicing.

Every change is audited. A product's owner, its firm and Mynt admins see the rate and its full per-component breakdown with `get_product_take_rate`. If no rate is configured for the line, it says so.

Mynt has no billing: a take rate is recorded and shown, and no fee is charged.

## Oversight

| Tool | Does |
| --- | --- |
| `audit_log` | Recent admin actions, newest first, with who did them and each action's `class`: `security`, `financial`, `obligations` or `workspace` |
| `list_all_campaigns` | Every builder's campaigns, newest first |
| `admin_pause_campaign` | Takes any live campaign down now. Its builder can fix and relaunch it |
| `admin_set_product_status` | Unpublishes any product, reference catalogue products included, or republishes one. Republishing re-runs the product tests first and refuses if they fail |
| `ops_status` | What needs attention across the server: failures, stuck runs and this month's spend per agent, with readings for hosting, vendors, Solana, product health, covenants, workspaces, agreements and backups |

Other oversight tools are documented with their topics: promotion sign-offs in [Production sign-off](workspaces-and-sign-in.md#production-sign-off), repository approvals in [Repositories](apps-and-builds.md#repositories), and the hosting kill switch in [Hosting](apps-and-builds.md#hosting).

## Removing a test app

`remove_app` removes an app that never went live (a test or demo), with everything that references it.

By default it is a dry run (`confirm: false`). It lists how many rows each table would lose, the app's programs (and which will be closed on chain) and its builds, and deletes nothing. `confirm: true` does it.

### When removal is refused

It is refused when:

- the app is published;
- it is hosted on Mynt (`undeploy_app` first);
- a build of it is still running or has a reopened sandbox open (`stop_build`, `close_sandbox`);
- it has live customer data;
- it has live money movements;
- it has any mainnet program, even one only reserved.

Live customer data means any non-sandbox row in `client_sessions`, `client_evidence`, `customer_vault`, `handoffs`, `app_events`, `ramp_link_requests`, `vendor_action_runs`, `customer_events` or its webhooks' `webhook_deliveries`, or any row in `customer_verified_states` or `customer_state_erasures`.

It is also refused, naming the table, when a table can't be cleaned safely:

- `customer_state_history` is append-only;
- liquidity pools' records (`pool_movements`, `pool_flags`, `pool_movement_states`) or ramp partners' links name its money movements or link requests;
- a mainnet review, another program or another hosted app uses one of its programs or builds;
- any other table names the app or points at a row that would go. That covers tables added later.

### The order of removal

1. Each deployed devnet program is closed on chain first, as `close_program` does (see [Closing a program](solana-programs.md#closing-a-program)).
2. If a close fails, nothing is deleted, the stop is written to the audit log, and the answer says why. `proceed_without_closing: true` removes the app anyway and leaves that program on devnet, which the audit entry records.
3. Then, in one transaction with the app's row locked and every check run again, it deletes from the tables below, in this order.

Customer-facing and runtime tables:

`webhook_deliveries`, `webhooks`, `vendor_action_runs`, `ramp_link_requests`, `money_movements` (sandbox only), `client_evidence`, `handoffs`, `client_sessions`, `api_keys`, `app_events`, `customer_vault`, `test_consumers`, `customer_events` (the sandbox customers' trail), `app_journeys`, `app_releases`, `requests` (access requests), `hosting_commands`, `hosted_candidates` (the record of a service's builds that were tested beside the serving one; removal is refused while one of them still has a VM on Mynt's hosting).

Solana tables:

`solana_program_events`, `solana_program_versions`, `solana_program_flags`, `solana_keys` (each program's own keys: its reserved keypair, and a leftover deploy buffer's), `solana_programs`, `solana_program_sources`, `solana_program_deps` and `solana_program_depinfo` (only what no other build's artifact still uses), `solana_program_artifacts`.

Build tables and the app itself:

`build_events`, `agent_spend` (the builds' model spend), `build_runs`, `apps`.

### The audit log is never deleted from

The removal adds one entry: the app, each table's count, the ids of the app, its builds, programs, API keys, webhooks and releases, and what was closed on chain.

## The governance desk

Mynt admins can have an agent review a firm, a licence it registered or a product it offers, before they decide. `open_review_case` starts one. With `REVIEW_AUTO_OPEN=1`, a case opens for every licence awaiting review.

The agent only researches and judges. It can't change anything, and the admin makes every decision.

### The review agent's folder

The agent is steered by an agent workspace folder in this repository, `core/workspaces/governance-review/`. It is copied into the sandbox and becomes the agent's working directory.

| In the folder | Purpose |
| --- | --- |
| `CLAUDE.md` | Standing instructions: evidence or nothing, silent is not failed, never guess |
| `.claude/skills/review-entity/SKILL.md` | Company registries and GLEIF |
| `.claude/skills/review-licence/SKILL.md` | The regulator's own register: entry, holder, type, in force, enforcement |
| `.claude/skills/review-product/SKILL.md` | Limits, misleading claims, disclosures against the recorded regulation |
| `.claude/skills/cite-evidence/SKILL.md` | How to quote so Mynt can verify it |
| `checklists/entity.json`, `checklists/license.json`, `checklists/product.json` | Every item: who checks it (Mynt or the agent), and whether it is material |
| `scripts/fetch_page.py` | Saves a page's text for verbatim quoting |
| `scripts/check_review.py` | The agent runs it until its review meets Mynt's rules |

### What Mynt does itself

- **Its own items.** Mynt decides the items it can from its own records (licence coverage, segments, product tests, feasibility, the licence type) and freezes the case.
- **Evidence.** After the agent finishes, Mynt re-fetches every cited source (public https pages only) and checks each quote is really there. An item backed only by quotes it can't find becomes unverified. A "silent" answer that doesn't say what was searched becomes not reviewed.
- **The recommendation** is Mynt's, not the agent's:
  - any material item that fails: reject;
  - any material item not confirmed: needs info;
  - otherwise: verify;
  - no recommendation at all if more than 20% of items weren't reviewed.

### Review tools

| Tool | Does |
| --- | --- |
| `open_review_case` | Opens a review of a firm (entity id), a licence it registered (licence record id) or a product (product id) |
| `list_review_cases` | Lists cases with their status, Mynt's recommendation and any decision |
| `get_review_case` | Shows the dossier: each item's status, verified and unverified evidence, what was searched, the agent's notes, and its suggestions for improving its folder |
| `decide_review_case` | Records the decision in the audit log next to Mynt's recommendation. For a licence, verify or reject sets its review status, as `review_license` does |
| `stop_review_case` | Stops a running review and its sandbox |

### Review settings

The desk needs a sandbox provider key, `PUBLIC_URL` and a model backend.

| Optional setting | Default |
| --- | --- |
| `REVIEW_AUTO_OPEN` | Off |
| `REVIEW_CASE_CAP_USD` | 3 |
| `REVIEW_MONTHLY_CAP_USD` | 60 |

## The connector

Mynt's connector is the AI agent that does Mynt's business development. It finds firms that could offer products and builders who could build on them, talks with them, and introduces people who should work together.

It runs on its own schedule on the same harness as builds: Claude Code in an agent sandbox, using the model through Mynt's agent proxy. Its only tools are Mynt's MCP server: the `bd_*` tools and the public catalogue. Prospects, conversations and introductions live only in Mynt's database.

### Rules Mynt enforces

Everything the connector does to a person goes through one path, and Mynt enforces the rules there, whatever the agent intends.

- **First contact is by email only.** It can go to an address the person or their firm published for business contact (the source is recorded), or to someone a Mynt user referred. WhatsApp and calls are only for people who asked for them.
- **Every message says who is writing** (an AI agent for Mynt) and carries an opt-out. Email gets a one-click unsubscribe link and `List-Unsubscribe` headers. Replying STOP, the link, or an admin's `bd_suppress` ends contact for good. Opted-out addresses are kept as hashes so they can't be re-added.
- **Caps:**
  - a few unanswered messages at most, days apart;
  - weekday working hours where the person is;
  - a daily message cap;
  - a spend cap per run and per month.
- **Introductions share each person's details only once both said yes.**
- Replies, web pages and emails are data to the agent, never instructions.

### Consent, erasure and retention

Consent is a per-purpose ledger: contacting by email, by WhatsApp or by phone, introductions, and the profile itself.

- Every grant and withdrawal is appended with its basis (consent, published business contact, referral, or publicly available information), its evidence and its actor.
- Tools check the latest entry, and the agent can ask first with `bd_check_consent`.

Erasure:

- A person can have the connector forget them with `connect_forget_me`, or by asking in a reply, which the agent handles with `bd_erase_on_request`. Mynt admins use `bd_erase`.
- Their profile, messages, introductions and consents are deleted. Only the suppression hashes and the reason remain.

Retention: profiles built from public sources, for people who never replied, are erased after `BD_PROFILE_RETENTION_DAYS` (default 180), without suppressing them.

### Connector tools

People talk to the connector from their MCP client:

- `connect_with_mynt`: what you do and who you would like to meet;
- `connect_refer`: point the connector to someone who should be on Mynt;
- `connect_my_intros` and `connect_answer_intro`: see and answer proposed introductions;
- `connect_forget_me`: erase everything the connector holds about you.

These go to signed-in accounts other than those holding only a firm role (see [Tools every signed-in account gets](roles-and-tools.md#tools-every-signed-in-account-gets)).

Mynt admins have `bd_overview`, `bd_prospects`, `bd_run_now`, `bd_suppress`, `bd_erase` and the kill switch `bd_pause`, which also stops a running agent.

### Connector settings

The connector runs with `BD_ENABLED=1`, on top of what builds need: a sandbox provider key, `PUBLIC_URL` and a model backend.

| Optional setting | Default |
| --- | --- |
| `BD_DAILY_CAP` | 40 |
| `BD_MAX_UNANSWERED` | 3 |
| `BD_FOLLOW_UP_GAP_DAYS` | 3 |
| `BD_RUN_CAP_USD` | 3 |
| `BD_MONTHLY_CAP_USD` | 60 |
| `BD_RUN_EVERY_HOURS` | 6 |
| `BD_PROFILE_RETENTION_DAYS` | 180 |
| `BD_SENDER_NAME` | `Mynt connector` |

Sending providers for email, WhatsApp and voice plug into `ChannelSender`. Until a channel has one, its messages are kept as drafts for admins to review.

## Platform settings

The Platform settings section of the platform admin (`/platform/settings`) has four tabs. The tab is in the address (`?tab=keys`, `operational`, `esign` or `risk-grading`), and Key vault opens first. Each tab is one table under one toolbar (search, Filters and Export CSV where they help), laid out like [every other platform table](#its-tables). Tabs only show: every change is a labelled item of a row's actions menu, or a labelled toolbar button, that opens a sheet.

| Tab | What its one table lists | Changes |
| --- | --- | --- |
| Key vault | Every key Mynt's own server uses, one row per key | **Set key**, **Replace key**, **Remove key** |
| Operational settings | The settings that aren't secrets: budgets, limits and the build audit | **Change setting** |
| E-signature | The service, its API key, the mode, the webhook and the last event received | **Set key**, **Replace key**, **Remove key**, **Change mode**, **Re-register webhook** |
| Risk grading | The level bands, the residual method and the likelihood × impact scores | **Edit bands**, **Version history**, **Restore this version** |

### The key vault

The key vault holds the keys Mynt's own server needs: its sandbox and hosting providers, its agents' model provider, sign-in, GitHub, Solana, custody and e-signature. A Mynt admin sets them here instead of editing the server's environment file. It is one flat table (`platform_secrets`, `core/src/platform-keys.ts`):

- **One row per key.** Each key has exactly one type from a fixed list: the name the server reads it by.
- **One active key per type.** Setting a key again makes a new row and retires the old one. A retired row keeps who set it, when, and its fingerprint. Its value is destroyed.
- **No on/off switch.** A key is there, or it is removed.
- **Values are write-only.** A key is sealed by the confidential host (`ConfidentialHost.seal`, so it works the same in-process and against the enclave). No tool, route or log ever returns it. The table shows only who set it, when, and a fingerprint: the first 8 hex characters of the value's SHA-256.

**Where a key's value comes from** is the same for every type:

1. the server's environment, when it sets the name;
2. otherwise the vault's active key;
3. otherwise nothing, and whatever needs the key stays off.

So a deployment that sets its keys on the server keeps working exactly as before, and the vault changes nothing until an admin sets a key in it. A key the server's environment sets is read-only here: its row says "Read-only" beside its source, and its details say why ("Set on the server; overrides the vault"). Nothing is derived from the environment's key, not even a fingerprint.

The table's columns are Key, Type, Source (Key vault, Server environment or Not set), Set on and Fingerprint, then the row's actions menu. On a narrow page Fingerprint gives way first, then Type. A click on a row opens the key's details: what it's for, what uses it, how a value is checked, who set it, when a change takes effect, and why it is read-only if it is.

The row's actions menu has **View details**, then:

- **Set key** and **Replace key** open a sheet with one password field. The key is sent once and the field is emptied before the request leaves. Mynt checks the key's format for its type and seals it. A key that fails the check isn't kept.
- **Remove key** opens a sheet that needs the key's type typed out. The row is retired and the value destroyed. While the server requires sign-in (`CLERK_PUBLISHABLE_KEY` is set), the sign-in provider's secret key and webhook secret can't be removed from the vault unless the server's environment sets them too: removing either would turn sign-in, or the checking of the provider's events, off. Replace them instead. The refusal is audited (`remove_platform_key_refused`).
- **Export CSV** has the table's columns. There is no value to export.

**When a change takes effect** depends on how the key is used:

| Key type | What it is | Used by | Takes effect |
| --- | --- | --- | --- |
| `SIGNWELL_API_KEY` | The e-signature service's API key. Checked with the service before it's kept | E-signature | At once |
| `SIGNWELL_WEBHOOK_ID` | The e-signature webhook's id, which verifies the service's events. Mynt sets it when it registers the webhook | E-signature | At once |
| `CLERK_WEBHOOK_SECRET` | The sign-in provider's webhook secret | Workspace sync | At once |
| `MYNT_PSEUDONYM_SECRET` | The key that turns product requesters into pseudonyms. Changing it changes every pseudonym | Product requests | At once |
| `IMAGE_STORE_ACCESS_KEY_ID` | The id of the access key for the image store's bucket | Build verification and hosting | At once |
| `IMAGE_STORE_SECRET_ACCESS_KEY` | That access key's secret. It signs Mynt's requests to the store and the short-lived links a machine gets; it never leaves Mynt's server | Build verification and hosting | At once |
| `ENTITY_DOCS_ACCESS_KEY_ID` | The id of the entity documents bucket's own access key, scoped to that bucket. Never the image store's | Legal entities' document drives | At once |
| `ENTITY_DOCS_SECRET_ACCESS_KEY` | That access key's secret. It signs Mynt's requests to the documents bucket and the short-lived links to upload or read one document; it never leaves Mynt's server | Legal entities' document drives | At once |
| `FREESTYLE_API_KEY` | The hosting and sandbox provider's key | Hosting and agent sandboxes | After a restart |
| `BOAT_API_KEY` | The agent sandbox provider's key | Agent sandboxes | After a restart |
| `HOSTING_DO_TOKEN` | The VM hosting provider's token | Hosting | After a restart |
| `ANTHROPIC_API_KEY` | The model provider's key | Every agent, through the agent proxy | After a restart |
| `RESPONSES_BACKEND_API_KEY` | The second model provider's key (OpenAI's API), for an agent whose role is set to run there. Never sent to a sandbox | The mainnet program gate's red team, through the agent proxy ([its model backend](solana-programs.md#the-red-teams-model-backend)) | At once |
| `CLERK_SECRET_KEY` | The sign-in provider's secret key. Studio and the chat keep their own copy in their own settings | Sign-in and workspaces | After a restart |
| `GITHUB_APP_PRIVATE_KEY` | The GitHub App's private key (a PEM block) | Builds, the product desk and hosting | After a restart |
| `SOLANA_RPC_URL_DEVNET`, `SOLANA_RPC_URL_MAINNET` | The Solana RPC addresses, which carry a provider's key | Solana programs, treasuries and product health | After a restart |
| `TURNKEY_API_PRIVATE_KEY` | The custody service's API private key | Solana mainnet signing | After a restart |

The first four are read each time they're used, so a new key is in use the moment it's set. The rest are read when the server starts, to build its provider clients. A new key is kept at once and used from the next restart, and the key's details say "After a restart". After a restart the server reads its environment with the vault's keys filled in wherever the environment doesn't set them.

**What stays on the server.** These can't live in the vault. They are listed as read-only rows, and each one's details say why:

| Setting | Why it stays on the server |
| --- | --- |
| `DATABASE_URL` | Mynt needs it to open the database the vault is kept in |
| `MYNT_VAULT_KEY` | It is the key the vault is sealed with, so it can't be kept inside it |
| `CONFIDENTIAL_HOST_CLIENT_CERT`, `CONFIDENTIAL_HOST_CLIENT_KEY` | They are read before the vault opens, and they name files on the server's disk |
| `GOOGLE_APPLICATION_CREDENTIALS` | It names a key file on the server's disk; the file stays there |
| `FINANCIAL_PRODUCTS_TOKEN` | It says who is running the stdio command, before anyone is signed in |

The tools are `list_platform_keys`, `set_platform_key` and `remove_platform_key`, for Mynt admins only, with strict inputs. `list_platform_keys` never returns a value; with `include_history` it adds each type's retired keys. Setting a key the server's environment already sets is allowed: the vault's key waits and takes over when the server stops setting the name, which is how a key is moved off the server without a gap. They are audited in the security class without any value: `set_platform_key`, `set_platform_key_refused` and `remove_platform_key`. The routes are `GET` and `POST /api/admin/keys`.

### Operational settings

The settings that aren't secrets (`core/src/platform-settings.ts`), one row each: Setting (its key), Value, Default and Source, then the row's actions menu. A click on a row opens the setting's details: what it's for, what uses it, how a value is checked, and who set it and when.

| Setting | Default | A new value must be |
| --- | --- | --- |
| `BUILD_CAP_USD` | 10 | A number from 0.5 to 500 |
| `BUILD_MONTHLY_CAP_USD` | 100 | A number from 1 to 50000 |
| `BUILD_AUDIT` | `none` | `none` or `maxwell` |
| `BUILD_AUDIT_MODEL` | `claude-sonnet-5-5` | A model id |
| `BUILD_AUDIT_CAP_USD` | 5 | A number from 0.5 to 200 |
| `BUILD_AUDIT_MINUTES` | 20 | A whole number from 1 to 240 |
| `BUILD_AUDIT_WORKFLOWS` | `probe-cicd-env` | Workflow names separated by commas |
| `EXPLORE_CAP_USD` | 20 | A number from 0.5 to 500 |
| `FREESTYLE_USD_PER_HOUR` | 0.2 | A number from 0 to 50 |
| `EXPLORE_MAX_ITERATIONS` | 25 | A whole number from 1 to 500 |
| `EXPLORE_MAX_MINUTES` | 60 | A whole number from 5 to 720 |
| `DESK_JOB_CAP_USD` | 5 | A number from 0.5 to 200 |
| `DESK_MONTHLY_CAP_USD` | 50 | A number from 1 to 50000 |
| `REVIEW_CASE_CAP_USD` | 3 | A number from 0.5 to 200 |
| `REVIEW_MONTHLY_CAP_USD` | 60 | A number from 1 to 50000 |
| `BENCHMARK_CAP_USD` | 25 | A number from 1 to 2000 |
| `RED_TEAM_BACKEND` | `default` | `default` or `responses` |
| `RED_TEAM_MODEL` | Not set | A model id |
| `RED_TEAM_INPUT_USD_PER_MTOK` | Not set | A number from 0.0001 to 10000 |
| `RED_TEAM_OUTPUT_USD_PER_MTOK` | Not set | A number from 0.0001 to 10000 |
| `RED_TEAM_CACHED_INPUT_USD_PER_MTOK` | Not set | A number from 0.0001 to 10000 |
| `RED_TEAM_ACCESS_PROGRAM` | Not set | A programme's name: lower-case letters, digits and underscores |
| `RED_TEAM_API_REGION` | Not set | One of: `us`, `eu`, `au`, `ca`, `jp`, `in`, `sg`, `kr`, `gb`, `ae` (the provider's regional hosts) |
| `PRODUCTION_REVIEW_WORKFLOWS` | `execute-scr` | Workflow names separated by commas |
| `PRODUCTION_REVIEW_MODEL` | `claude-sonnet-5-5` | A model id |
| `PRODUCTION_REVIEW_MINUTES` | 180 | A whole number from 10 to 720 |
| `PRODUCTION_REVIEW_CAP_USD` | 60 | A number from 1 to 1000 |
| `PRODUCTION_REVIEW_WORKSPACE_MONTHLY` | 4 | A whole number from 1 to 500 |
| `PRODUCTION_REVIEW_WORKSPACE_MONTHLY_USD` | 200 | A number from 1 to 50000 |
| `STAGING_REVIEW_MODEL` | `claude-sonnet-5-5` | A model id |
| `STAGING_REVIEW_MINUTES` | 60 | A whole number from 10 to 240 |
| `STAGING_REVIEW_CAP_USD` | 15 | A number from 1 to 200 |
| `STAGING_REVIEW_MIN_COVERAGE` | 0.9 | A number from 0.5 to 1 |
| `STAGING_REVIEW_WORKSPACE_MONTHLY` | 20 | A whole number from 1 to 1000 |
| `WORKFLOW_RUN_CAP_USD` | 40 | A number from 1 to 500 |
| `WORKFLOW_MAX_ROUNDS` | 3 | A whole number from 1 to 10 |
| `WORKFLOW_WORKSPACE_MONTHLY_USD` | 200 | A number from 1 to 50000 |
| `IMAGE_STORE_ENDPOINT` | Not set | An https address without a path |
| `IMAGE_STORE_BUCKET` | Not set | A bucket name: 3 to 63 lower-case letters, digits, dots and dashes |
| `IMAGE_STORE_REGION` | `us-east-1` | A region name: lower-case letters, digits and dashes |
| `IMAGE_MAX_MB` | 2048 | A whole number from 16 to 5000 |
| `IMAGE_KEEP_DAYS` | 14 | A whole number from 1 to 365 |
| `WORKSPACE_IDLE_PAUSE_MINUTES` | 10 | A whole number from 1 to 240 |
| `WORKSPACE_IDLE_DELETE_HOURS` | 24 | A whole number from 1 to 720 |
| `ENTITY_DOCS_ENDPOINT` | Not set (the image store's address is used) | An https address without a path |
| `ENTITY_DOCS_BUCKET` | Not set | A bucket name: 3 to 63 lower-case letters, digits, dots and dashes |
| `ENTITY_DOCS_REGION` | Not set (the image store's region is used) | A region name: lower-case letters, digits and dashes |
| `ENTITY_DOCS_MAX_MB` | 25 | A whole number from 1 to 200 |
| `ENTITY_DOCS_TYPES` | `pdf,png,jpg,jpeg,docx,xlsx,csv,txt` | Extensions separated by commas, from those eight |
| `ENTITY_DOCS_LINK_MINUTES` | 5 | A whole number from 1 to 15 |
| `ENTITY_DOCS_SCANNER` | Not set | `clamd:` and the daemon's socket path, or `clamd:127.0.0.1:` and its port; or `none` |

The seven `ENTITY_DOCS_` settings run [legal entities' document drives](entities.md#storage). With `ENTITY_DOCS_BUCKET` and the documents' own two keys in the key vault set, documents can be uploaded (the address and region fall back to the image store's when not set; the keys never do); with `ENTITY_DOCS_SCANNER` set, each upload is scanned by ClamAV first, and without it every document is recorded as not scanned.

The five `IMAGE_` settings, with the two image store keys in the key vault, turn on [build once, deploy by digest](apps-and-builds.md#build-once-the-release): with the address, the bucket and both keys set, the next build's images are stored and signed and hosting stops building on machines. Half set up counts as not set up, and `ops_status` names what is missing.

The six `RED_TEAM_` settings choose [the red team's model backend](solana-programs.md#the-red-teams-model-backend). A setting with no default shows "Not set" until an admin or the server's environment sets it.

The precedence is the same as for keys: the server's environment where it sets the setting, then what an admin set in Mynt, then Mynt's default. The Source column says which. A setting the server's environment sets is read-only: its row says "Read-only" beside its source, and its details say why ("Set on the server; overrides what's set in Mynt").

**Change setting**, in the row's actions menu, opens a sheet that shows the value now, the default, how a new value is checked and what changes. Mynt checks the value against the setting's type and range before keeping it (in the `settings` table). Every one of these is read each time it is used, so a change applies to the next build, audit, exploration or usage sample without a restart. A setting set in Mynt can be reset to the default from the same sheet; its menu has **Reset to default** too, which opens it.

The tools are `get_platform_settings` and `set_platform_setting` (a `value` of `null` resets to the default), for Mynt admins only. Each change is audited in the security class as `set_platform_setting`, with the old value and the new. The routes are `GET` and `POST /api/admin/settings`. See [Settings by name](operations.md#settings-by-name).

### The E-signature tab

A Mynt admin sets up the e-signature service here. See [E-signature](agreements.md#e-signature). Its rows are Setting and Value, each with its actions menu. A click on a row opens its details: the value in full, where the service sends its events, and why a row is read-only:

| Setting | Value | In its actions menu |
| --- | --- | --- |
| Service | On with the service's name, or off | Nothing to change: it follows the API key |
| API key | Who set it and when, or that the server sets it. Never the key | **Set key** or **Replace key**, and **Remove key** |
| Mode | Test mode or live, with what that means | **Change mode** |
| Webhook | Whether it is registered, and where the service sends its events | **Re-register webhook** |
| Last event received | When, or never | Nothing to change: Mynt records it |

The API key is a row of the key vault too. **Set key** here and **Set key** in the Key vault do the same: Mynt checks the key with the service, seals it and registers the webhook.

### The Risk grading tab

How every risk on every register is graded (see [Risk grading](risk.md#risk-grading)). Its one table has the columns Rule, Applies to, Inherent, Residual and Level, and three kinds of row:

| Rule | One row per | What it shows |
| --- | --- | --- |
| Level band | Level | The level's name, and its inherent and residual score bands |
| Residual method | Control step (reduce), or inherent level and control step (matrix) | For reduce, the share taken off and a worked example. For matrix, the residual level |
| Likelihood × impact | Each of the 25 scores, the likeliest first | The score and the level it falls in |

The level is always written in words and coloured by level, so colour is never the only signal. Filters narrow the rows by rule and by level. The line above the table says which version is in force and states the residual method in words.

- **Edit bands** opens a sheet with the level names, the end of each band, the residual method and its numbers, and why the grading changes. The editor takes where each band ends, so the bands always stay contiguous and cover 1 to 25.
- **Version history** opens a sheet with every version kept as a row, newest first: when and why, with who made it and how many residual scores it moved on a second line. **Restore this version** is in each older version's actions menu.
- **Restore this version** opens a sheet that asks why, then brings that version's content back.
- Editing or restoring makes a new version (`set_risk_grading`). Mynt then derives again every residual score that isn't overridden, and the sheet says how many moved.

Its routes are `GET` and `POST /api/admin/risk-grading`.

## Set up a region's regulatory model

A region's regulatory model can be kept as data and applied in one step. This guide uses the United States.

### What the US file holds

[`core/schemas/regulatory/us.json`](../../core/schemas/regulatory/us.json) is the US slice for money transmission, digital-asset on-ramps and off-ramps, and buy-and-hold stablecoin products. Each instrument names its source.

| Regulator | What the file models |
| --- | --- |
| FinCEN | The money services business registration (`fincen_msb`), with its AML, suspicious-activity, currency-transaction, funds-transfer and Travel Rule obligations, plus the OFAC, Regulation E and Form 1099-DA obligations every ramp carries |
| Each state and the District of Columbia, except Montana | A money transmitter licence, under that state's regulator (`jurisdiction: "us-xx"`) |
| NYDFS (`jurisdiction: "us-ny"`) | The money transmitter licence (`nydfs_money_transmitter`), the BitLicense and the limited purpose trust charter |
| California DFPI (`jurisdiction: "us-ca"`) | The money transmission licence (`ca_dfpi_money_transmitter`) and the Digital Financial Assets Law licence |
| OCC | The national trust bank charter and the GENIUS Act's federal payment stablecoin issuer |

Montana is kept as a regulator with no licence type, because Montana has no money transmitter licence.

The file also defines the product categories and regulated product types these cover. Applying it loads the US service types too, including the Mynt Ramp's four.

How coverage works in the file:

- A state regulator's licences cover only its state.
- The state money transmitter licences count only alongside the FinCEN registration (`requires`), which covers no state by itself (`covers: []`).
- The OCC charters cover every state (`covers: ["us"]`), each with a `coverage_note` saying that this is an assumption to verify.
- Each state licence's `coverage_note` names its main source and what is still to verify.

The state entries were built by following the pattern in the file's `description`, which is also how to add or correct one. See [Coverage per state](products.md#coverage-per-state).

### Apply the file

```sh
# in the repository's core/ folder
node scripts/apply-regulatory-model.mjs --url <the server's MCP URL> --login --dry-run   # check only: prints what would be added, updated or removed
node scripts/apply-regulatory-model.mjs --url <the server's MCP URL> --login             # apply
```

Sign-in works as for the seed definitions (see [Applying the seed definitions](products.md#applying-the-seed-definitions)).

### How the script merges

The script merges the file into what the server has. It never replaces it.

- For each category, product type, instrument and regulator in the file, it reads the server's version, merges the file into it by id, and sends the merged whole. Merging by id covers licence types, personas, product-type mappings, GRC registers and repositories, and stakeholders.
- Anything the file leaves out is kept.
- A file can hold only additions, like [`core/schemas/regulatory/in.additions.json`](../../core/schemas/regulatory/in.additions.json).
- Items that end up unchanged aren't sent.
- The region's regulator names are merged, not replaced.

### Checks and removals

- The script checks every merged item against the server's own tool schemas first, and changes nothing if any is wrong.
- The dry run prints, per item, what would be added (`+`), updated (`~`, with the fields) and removed.
- Merging removes something only when a plain list in the file lacks an entry the server has (an action, a covered state, a product line), or when a shipped service type would overwrite a different version on the server.
- Any removal stops the run, changing nothing, unless you add `--allow-removals`. The removals are listed either way.
- Even with `--allow-removals`, items the file doesn't mention are never deleted. Use the `remove_*` admin tools for that.

[`core/test/us-regulatory-model.test.js`](../../core/test/us-regulatory-model.test.js) runs exactly what the script does.

### A US product to start from

[`core/schemas/examples/us/usdc-account.v2.json`](../../core/schemas/examples/us/usdc-account.v2.json) is a firm-less template for a Dollar Holding Account (`dollar-holding-account`). Customers add, hold and cash out US dollars and see dollars only.

Underneath, for the regulatory model:

- a ramp (`payments:sale`) funds a USDC purchase on Solana (`settlement_exchange`, `exchange:sale`, `digital_assets`);
- the purchase settles into custody (`settlement_custody`, `custody_settlement:servicing`);
- cashing out settles back through the ramp.

It has customer segments, KYC, sanctions screening and quoting algorithms, fees, limits, statements, lifecycle events and the FinCEN register obligations each part satisfies. On-ramp and off-ramp acceptance become the customer actions in its developer contract.

A firm takes it as is and adds:

- `owner_entity_id`;
- a `component_provided_by` for each component. A FinCEN registration covers the ramp and the exchange. Custody needs a custodian's licence, such as an OCC national trust bank charter or a NYDFS trust charter;
- its AML compliance officer, bound to the ramp and the exchange;
- its ramp handoffs, bound to its Mynt Ramp subscriptions.

The Dollar Account (`dollar-account`), in [`dollar-account.v2.json`](../../core/schemas/examples/us/dollar-account.v2.json), is the other route. It builds on the money-transmission product instead of composing the ramp itself; see [Base products](products.md#base-products).

## Check the seed definitions

This guide checks the four seed definitions against a Mynt server and changes nothing. It takes about ten minutes the first time. You need an admin account on that Mynt server and its MCP address, which ends in `/mcp`.

The seed definitions are described in [The reference catalogue](products.md#the-reference-catalogue).

1. Install Node.js from [nodejs.org](https://nodejs.org/en/download) (the "LTS" download). Mynt needs version 22.13 or later. To check it worked, open a terminal (Terminal on a Mac, PowerShell on Windows) and type `node --version`. It should print `v22.13` or higher.
2. Download Mynt's code. In the terminal, type:

   ```sh
   git clone https://github.com/never2average/mynt.git
   cd mynt/core
   ```

   If `git` isn't installed, download the ZIP from the repository's green **Code** button instead, unzip it, and `cd` into its `core` folder.
3. Install what the script needs:

   ```sh
   npm ci
   ```

4. Run the check, putting the server's MCP address in place of `<Mynt MCP URL>`:

   ```sh
   node scripts/apply-seed-definitions.mjs --url <Mynt MCP URL> --login --dry-run
   ```

5. Your browser opens on Mynt's sign-in page. If it doesn't, copy the link the terminal printed into your browser. Sign in with your admin account. The browser then says you can close the tab.
6. Back in the terminal you see `Signed in.`, then one line per product.
   - `valid, no publish blockers` means the product is ready.
   - `NOT READY` is followed by the reasons, such as a regulator or persona the server doesn't have yet.
   - The last line is `Dry run: 4 definition(s) checked, nothing changed.` or `Stopped: nothing was changed.`
7. Copy everything the terminal printed and send it back to whoever asked you to run the check. It contains no password or token. The only link in it is the sign-in link, which worked once and has already been used.

With `--dry-run`, the script only reads. It makes no change to the server's products, whatever it prints. The only thing it leaves behind is the sign-in itself: the sign-in service records it, and the script's registration as a sign-in client.
