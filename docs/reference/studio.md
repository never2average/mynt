# Mynt Studio

This file is for anyone using Mynt Studio: builders, licence providers, vendors, liquidity providers and Mynt admins. It describes what each page shows, its tabs and its actions.

Mynt Studio is a web app on top of Mynt's MCP (Model Context Protocol) server. You sign in with your own Mynt account, and everything Studio does goes through Mynt as you: Mynt checks every call against your roles. How Studio is built and run is in [its README](../../platform/studio/README.md).

Two rules hold on every page:

- **Tabs show, actions change.** A tab only shows information. Anything that changes state (promoting, inviting, signing, archiving) is a labelled button that opens a sheet. In the platform admin's tables, a row's actions are the labelled items of the row's actions menu instead (see [Its tables](platform-admin.md#its-tables)).
- **Nothing unmeasured is shown as 0.** A figure Mynt doesn't measure reads "Not measured", and a part whose tool this Mynt lacks says it isn't available yet, with the reason.

## Sidebar

Every Studio page has a left sidebar, collapsible to icons. From top to bottom it holds:

1. **The workspace switcher.** Your workspaces, then **Create workspace**.
2. **The fixed pages**, in this order: Dashboard, Licences, Marketplace, Audits, Settings. Then **Earn**, for builders and liquidity providers, **My services**, for vendors, and **My firm**, for licence providers.
3. **Apps and products.** The selected workspace's apps and your own financial products, in three folders by stage: Production, Staging and Ideas.
4. **Platform admin**, for Mynt admins only.
5. **Your account.** Your avatar, name and email, and Log out.

Everything is scoped to the selected workspace, which is remembered in a cookie. The cookie is not a credential: Mynt checks membership on every call.

### Who sees what

| Your roles | What the sidebar shows |
|---|---|
| Builder | Everything above except My services, My firm and Platform admin |
| Licence provider, without the builder role | Dashboard, Licences and My firm. Licences and My firm open |
| Liquidity provider, without the builder role | Dashboard (the investor view) and Earn |
| Vendor | My services is added |
| Mynt admin | Platform admin is added |

The sidebar always lists Dashboard, but a page opens only for a role that can use it. Without the builder role:

- a licence provider opens Licences and My firm;
- a liquidity provider opens the Dashboard's investor view and Earn;
- a vendor opens My services.

Every other page, the Dashboard included for a licence provider or a vendor who is not also a liquidity provider, shows one message: "Mynt Studio is for developers. Ask a Mynt admin for the developer role." For a vendor the message carries an **Open My services** button, and for a licence provider an **Open My firm** button. Someone with none of these roles gets that message on every page. Studio labels builders "developers" here, and vendors "service providers" on Marketplace and My services.

A builder with no workspace on Mynt yet is asked to **Create your workspace** first. Earn still opens.

Roles come from Mynt's `whoami` and are read again every five minutes, so a role that was revoked takes effect without signing out.

### The workspace switcher

The switcher picks the workspace that the dashboard, the folders and Settings show. Its menu also holds:

- **Rename workspace**, for owners and admins of the workspace;
- **Archive workspace** and **Unarchive workspace**, for owners (an archive can be undone for 7 days);
- **Give it a new organization**, for owners of a workspace whose organization was deleted;
- **Invitations (N)**, when you have pending invitations;
- **Create workspace**.

Each opens a sheet or a dialog. The rules behind them are in [Workspaces and sign-in](workspaces-and-sign-in.md#workspaces).

### Invitations

Joining a workspace is always explicit, never automatic. Pending invitations show as a banner on the dashboard and as **Invitations (N)** in the switcher's menu. Each one names the workspace, who invited you, the role, and what accepting grants on Mynt, with **Accept** and **Decline**. After accepting, Studio switches to the joined workspace.

### The stage folders

The three folders hold apps, financial products and services together, because all three move through the same stages. Each item says which it is: an icon, and "App", "Financial product" or "Service" to screen readers. A service opens its own workspace at `/services/<id>`.

- Exactly one folder is open at a time. Opening one closes the others, and the open one can't be closed.
- It starts at the stage of the app or product on screen, else the folder last picked (remembered in this browser), else Production.
- Collapsed, the sidebar shows the three folder icons with the open one marked. Clicking one picks it and expands the sidebar.

A product chat that hasn't made a product yet has no stage, so it isn't in the folders. Mynt keeps the chat, and it reopens at `/new?thread=<id>`. Studio has no list of these chats, so nothing in Studio links to that address.

An app or product moves between folders only through Mynt's checks, never by dragging it. See [Stages and promotion](workspaces-and-sign-in.md#stages-and-promotion) for apps and [Product stages](products.md#product-stages) for products.

### The page header

On every page outside an app or a product, a sticky header shows the page's name and, at the right, in this order:

| Control | What it does |
|---|---|
| **Search...** | Opens search (also Cmd+K or Ctrl+K). See [Docs and search](#docs-and-search) |
| The GitHub control | Your linked GitHub username, or **Link GitHub** |
| The wallet control | Your linked wallet, or **Link wallet** |
| **Build** | Opens the Build page |
| **Docs** | Opens the docs |
| The theme switcher | Light, Dark or System |

The GitHub control, the wallet control and Build are shown to builders only.

**The GitHub control.** Clicking your username opens a menu: up to five connected repositories with their approval in words (Approved, Waiting for an admin, Rejected), **View all** (Settings, Repositories), **Connect repository** and **Manage linked accounts**.

**The wallet control.** A linked wallet shows the wallet app's own icon and name once a browser wallet has connected it, else a wallet icon and the short address. Its menu names the network once, shows the full address with **Copy address**, offers **Connect wallet** while the wallet app isn't known, links to Earn for your roles (**Manage pools** for builders, **Provide liquidity** for liquidity providers), and **Manage linked accounts**.

The network is shown only when the address fits it; anything else says "Unknown network". Linking itself happens on the identity provider's account page; Studio never embeds a sign-in.

### Signing in and out

A visit to any page while signed out goes straight to Mynt's sign-in and comes back to that page. The only pages that don't need sign-in are the docs (`/docs` and `/connect`), where a failed sign-in lands (`/signin-error`) and where signing out lands (`/signed-out`, with **Sign in again**).

## Dashboard

The home page (`/`) has two views. A builder sees the builder view. A liquidity provider sees the investor view. Someone with both roles picks one from the header's breadcrumb ("Dashboard / Builder"); the choice is remembered in this browser.

### The builder view

| Part | What it shows |
|---|---|
| Needs attention | A strip at the top: what needs you, most severe first, each with a severity, a title, a detail and a link to the Studio page that fixes it. With nothing to show, the strip isn't shown |
| Key figures | Money moved, Build spend, Hosting and Apps live, each with its change on the last period, then Average build cost and Average build time |
| Money moved and Costs | Two charts, one above the other, under one toolbar row: a search of apps by name, App, App stage and Date range. The toolbar narrows the charts only |
| Recent activity | The newest entries of the workspace's audit trail, linking to Audits |

Money moved is the gross of settled live movements through your apps. It is not earnings, which Mynt doesn't measure yet. A period Mynt has no figure for is a gap in the chart, never 0.

With no apps yet, the page says so and points to Build. Where the figures come from is in [Profit and loss](workspaces-and-sign-in.md#profit-and-loss) and [Attention](workspaces-and-sign-in.md#attention).

### The investor view

For liquidity providers, in the same style:

| Part | What it shows |
|---|---|
| Needs attention | Only the items about investing (pools, positions, deposits, withdrawals, the treasury), and only when there are any |
| Key figures | Committed, Settled, Pending in, Available to withdraw, Queued for withdrawal, Paid out, Pools held and Returns. Committed and Paid out carry their history. Returns is the wind-down surplus claimed on chain; pools on rails pay none. With both sources, a line under the figures splits them into Devnet and Rails |
| Toolbar | A search of pools by name, Pool, Source (Devnet or Rails) and Date range (the last six months to start). It narrows the two charts only |
| Capital in | A chart of on-chain deposits by when they settled |
| Paid out | A chart, under Capital in, of withdrawal requests' paid amounts by when they became payable |
| Recent financial activity | The ten newest entries of the financial class of the audit trail (when, kind, summary, status). **View all** opens `/audits?tab=financial` |

Positions, pools, withdrawals and wallets in detail are on [Earn](#earn). A builder also has the wallet control in the page header.

A figure Mynt can't measure is a gap, never 0. Positions on rails carry no dated history, so with only those every period of both charts is a gap.

## Build

Build is the `/new` page and the **Build** button in every header. A labelled **Type** menu in the composer picks what is being built:

| Type | What it is |
|---|---|
| **App** | An app for customers, built on financial products |
| **Financial product** | A regulated product composed from primitives |
| **Service** | A service other builders plug in, listed in the Marketplace |

The choice is kept in the address (`?type=app`, `product` or `service`) and remembered in this browser. Links with `?product=` or `?thread=` open as before.

### Building an app

1. Describe what you want to build in the composer.
2. Pick the products it builds on, from the composer's Products picker or the **Products** tab. Both share one selection.
3. Send. Studio creates the app on the picked products in the selected workspace, starts its first build with your message as the goal, and opens the app's workspace on that build.

The first build runs on Mynt's own spend cap; Studio has no cap control. Until the message can be sent, the reason is the disabled Send button's tooltip. The same request sent twice creates one app.

The right side has two tabs:

| Tab | What it shows |
|---|---|
| **Templates** | App ideas for each of Mynt's app kinds. **Use** fills the composer and picks the idea's products. An idea with no published product to build on says so |
| **Products** | The products you may build on, and your own products with their stage |

A few ideas also show as chips under the composer. How app kinds and ideas work is in [Kinds and ideas on the Build page](apps-and-builds.md#kinds-and-ideas-on-the-build-page).

### Building a service

A service is the third kind of thing built on Mynt (see [Services](services.md)).

1. Pick **Service** in the Type menu.
2. Pick the service type and region, in place of the products picker. Each type shows the licence it needs. **Request a service type** asks Mynt's admins for one that doesn't exist (`request_service_type`).
3. Describe it and send. Studio creates the service (`create_service`), starts its first build, and opens `/services/<id>`.

The right side has two tabs: **Service types**, and **Requested service types** with each request's status.

Anyone who builds apps can create a service: services work like apps until they are listed, so neither the vendor role nor a firm is needed to build one, put it online and run Mynt's tests (Run practice test and Run conformance work for its builders too). On a Mynt without services the Service choice stays visible, the page says "Services come with Mynt's next update", and Send is disabled. Studio treats a Mynt admin as a vendor, as Mynt does.

### The Products tab

Each product shows a flag for each country it is offered in and its stage (Idea, Staging or Production). A product can be picked for an app once it is in Staging (for sandbox builds) or Production.

On your own products, the row has the labelled actions for its stage:

| Action | What it does |
|---|---|
| **Create product** | Opens the product chat (Financial product mode), with the tab's product lines in its composer. The product is created from the chat's draft card; there is no product form. The new product is listed as an Idea |
| **Move to staging**, **Move to production** | Opens the approval sheet with Mynt's checks for the next stage. For Production, "Production code review passed" is one of them: its row says where the review stands, and its **Request production review** button goes to the Security & risk tab |
| **Move back** | Moves the product to an earlier stage |
| **Archive**, **Unarchive** | Opens the archive sheet. The **Archived** filter lists your archived products |

Mynt's refusals, such as a licence or sponsorship that is needed, are shown in Mynt's words.

### Creating a financial product by chatting

In Financial product mode the chat is an assistant that drafts a product with you:

- It asks for what is missing, choosing only from Mynt's regions, regulators, categories and published products.
- Its draft shows in the chat as a card with the product's fields. The card's **Create product** creates it once, with your own click; a second click while it's being created does nothing. To change a field, tell the assistant and it drafts again. If Mynt refuses, its words stay on the card.
- Creating a product is always this chat, never a form. Every **Create product** button opens it: the composer's product picker, the Products tab (with its product-line filter in the composer), and an app template with no product to build on (with the template's problem in the composer).
- The Templates tab and the chips show product ideas here. A chip, or a row's **Use**, starts the chat with the idea.
- With no model configured, the chat says so: a product can't be created in Studio then, and your coding agent can create one with Mynt's `create_product` tool.

`/create-product` in the composer switches to this mode, and `/build-app` switches back. `/create-product <description>` sent from App mode goes there with its description. A message in App mode that clearly asks for a product only offers **Create product instead**: what is sent in App mode is always a build.

A product created here opens its own [product workspace](#the-product-workspace). Product chats are kept on Mynt for you, so they reopen in any browser you sign in from. See [Product ideas on the Build page](products.md#product-ideas-on-the-build-page).

### Builds

`/builds` lists every coding-agent build across your apps, newest first: key figures, then a table with search, filters for app and status, a date range and **Export CSV**. Cost and time are shown as measured, or "Not measured" with Mynt's reason. The page isn't in the sidebar; search finds it.

## The app workspace

Opening an app (`/<app id>`) shows the chat with Mynt's coding agent on the left and the app's tabs on the right. On a phone one side shows at a time.

### The chat

- A message steers the app's running build, or starts a new build with the message as its goal.
- The reply streams what the agent does: its words as it writes them, its commands and file edits as cards, and its reasoning as a collapsible block.
- While a session build is open, the composer has **Ship**, which finishes the build so Mynt can verify it.
- A message sent while the build is being verified is held ("Queued — sent when verification finishes.") and sent afterwards. It can be removed while it waits.
- Opening a past build rebuilds its conversation: its goal, the messages steered into it, its activity and how it ended.
- Only one build starts at a time per app, whoever starts it.

Typing `/` in the composer lists commands: one per tab (`/preview`, `/products`, `/agreements`, `/customers`, `/security`, `/pnl`, `/sdk`, `/activity`), `/risk` (the risk register, on Security & risk), `/ship`, `/fix` and `/add`.

How builds work is in [Coding-agent builds](apps-and-builds.md#coding-agent-builds).

### The app's tabs

Each tab is read live from Mynt for this app only: when it is opened, when the page comes back into view, and every 30 seconds while it is visible. It shows when it was last read and has **Refresh**.

| Tab | What it shows |
|---|---|
| **Preview** | The app running: a build's live preview while it is being coded, else the preview Mynt made when it verified the build |
| **Products** | The products this app uses, each with its stage and the licence providers sponsoring it, by state. An app holds no licences of its own; its products do |
| **Agreements** | The program agreements Production needs, the app's agreements with firms, and its vendor contracts, with **Propose agreement** for owners and admins |
| **Customers** | The customer personas this app targets, from its products, and the app's customers: a list (search, Filters by environment and product, the active dates with their quick choices, **Export CSV**, pages) whose rows open a customer's page. That page has a metadata card, then tabs, each a table: Activity (their trail), Products, Consents, Hand-offs (with vendor services) and Money. See [The customers' audit trail](runtime-api.md#the-customers-audit-trail) |
| **Security & risk** | The app's risk register (**Add risk**, **Review risk**; each risk with its inherent, control and residual scores, and a row opening [the risk's detail](risk.md#a-risks-detail)), Mynt's build checks and security events, an Images table for the newest verified build (each image's digest, size, whether Mynt's signature on it verifies, its scan and its SBOM), its [production code reviews](apps-and-builds.md#the-production-code-review) and the signals Mynt measures around the app: fraud, its vendors, conduct and its products. Code reviews is one table (Build, Kind, Status, Findings by severity, Coverage, Cost, Time, Started by, When; "Not measured" where Mynt has no figure) of the app's production and [staging](apps-and-builds.md#the-staging-code-review) code reviews, each row saying which kind it is, and a row opens that review's findings table. **Request production review** (owners and admins) opens a sheet with the build to review, how long it may take and what it costs at most; **Request staging review** (owners and admins, while the app is an idea or in Staging) opens the same sheet for the quick, advisory review, which never counts as the production one; **Stop review** is in a running review's sheet. An exception a Mynt admin recorded for a build is shown with its reason |
| **P&L** | Money moved and costs for this app, with the statement |
| **SDK** | Each product's integration kit: action, access, permitted actions, fields, contract and hand-off |
| **Activity** | The app's builds, its audit events and its customer events: every customer's trail, newest first, with Filters (event type, event, environment, who), dates, **Export CSV**, and a row's details (who did it and the record behind it) in a side peek |

There is no Licences tab on an app. Licence coverage is on each product's Compliance tab, and agreements are on the app's Agreements tab and the [Licences](#licences) page.

What the Agreements tab holds is described in [The app's Agreements tab](agreements.md#the-apps-agreements-tab), and the risk register in [Risk in Studio](risk.md#risk-in-studio).

### The app's top bar

Inside an app, the page header is replaced by the app's own bar:

- **Back**, then the app's name and stage.
- The stage control: **Promote to Staging** or **Promote to Production** (the next stage only) and, for owners and admins of the workspace, **Move back**.
- The app's hosting state and **Put online**.
- The preview's controls: back, forward, reload, the path, its width (desktop, tablet or phone) and open in a new tab.
- The build's measured cost and time.
- Search, the GitHub and wallet controls, Build, Docs and the theme switcher, as in the page header.

### Promoting an app

**Promote to Staging** and **Promote to Production** open a side sheet with Mynt's checks for the next stage. Each check has a status in words (and a red, amber or green mark), its detail and its fix: a link to a Studio page, or the tool that does it.

- **Promote** is enabled only when Mynt says the app can be promoted and you are an owner or admin of the app's workspace. Members see the checks, and that an owner or admin promotes.
- When Mynt asks for a Mynt admin's sign-off, the sheet shows its status, with **Request admin sign-off** until it has been asked for.
- **Move back** goes only to an earlier stage, with a reason.

The checks themselves are in [Stages and promotion](workspaces-and-sign-in.md#stages-and-promotion). Production needs a signed program agreement with every sponsoring licence provider; see [Production needs program agreements](agreements.md#production-needs-program-agreements).

### Put online in the top bar

The top bar shows where the app stands on Mynt's hosting: **Online at** its address (a link), **Deploying**, or **Not online**. Once the app has a build Mynt verified, it also has a labelled button:

| Button | When |
|---|---|
| **Put online** | The app isn't hosted yet |
| **Put the new build online** | The app runs an older build |
| **Hosting details** | The app already runs this build |

The sheet shows the build, the repository and commit it deploys, and what happens: Mynt's hosting builds exactly that commit on the app's own machine, the app gets its own public address, and its Mynt key is added at Mynt's edge, never stored on the app's machine.

For an app in **Production**, the sheet says up front who may do it and what Mynt checks:

- A member reads "only the workspace's owners and admins put a build online there", and the **Put online** button is off.
- An owner or admin reads the checks Mynt makes of the build first. If Mynt refuses, the sheet shows the refusal in Mynt's words, naming each failing check, and the build online stays.

In Ideas and Staging any member puts a build online, as before. Studio has no Take offline or Restart button for an app; those are the `undeploy_app` and `restart_app` tools, under the same rule.

A build that pushed to no repository can't be hosted. The sheet says so and offers **Choose repository**; the app's next build pushes there. The chat's composer offers the same **Put online** once a build has shipped. The full behaviour is in [Put online](apps-and-builds.md#put-online).

## The service workspace

A service's workspace is `/services/<id>`: the builder chat on the left, as for an app, and its tabs on the right.

### The service's header

The header shows the service's name, its stage and its offering's status in words (for example "Needs conformance" or "Listed in the Marketplace"). Its labelled actions:

| Action | What it does |
|---|---|
| **Promote to Staging**, **Promote to Production** | Opens the approval sheet with Mynt's checks for a service. Production lists it in the Marketplace |
| **Move back** | Moves it to an earlier stage. Out of Production unlists it |
| **Put online** | Hosts its newest verified build. Mynt then tests that build itself |
| **Archive**, **Restore** | Opens a confirm sheet (`archive_service`) |

### The service's tabs

Each tab is a read view. Changes are the labelled buttons.

| Tab | What it shows |
|---|---|
| **Overview** | The service's details (with the build serving, a new build being tested beside it, and whether it is open to sandbox testing, with the offering id to share) and its checklist, each step with its button: Put online, Ask the builder to add it, Run practice test, Run conformance, Set standard terms, Move to production. Its two Production steps, **Offered by a firm** and **Vendor role**, are marked "(for Production)"; when blocked they say what's missing and to ask a Mynt admin |
| **Contract** | The service type and region; what it takes in and gives back, as field tables (Field, Type, Required, Description); the endpoint Mynt derives; the signing rule; fixtures |
| **Conformance** | Practice runs, real runs and tests of new builds that didn't take over, in one table (When, Kind, Build, Result, Cases passed, Run by). A row opens its cases, then its transcript as a table (Case, Mynt sent, It answered, Mynt expected), for practice runs too. **Run practice test** and **Run conformance** |
| **Terms & pricing** | The standard terms versions (Version, Scope, Summary, Pricing, Set on, Set by, the document). **Set standard terms** |
| **Subscribers** | Firm, App, Terms version accepted, Since, Live or sandbox, Agreement status. Shown to the offering firm's own people; a workspace member from another firm reads "Not shown" with the reason |
| **Reliability** | Calls, error rate, response time and incidents from Mynt's own records. A figure Mynt doesn't record reads "Not measured" with the reason, never 0 |
| **Security & risk** | The same view as an app's, for the service |
| **Activity** | Builds, deploys, stage moves, conformance runs and terms changes (When, What, Detail, By) |

A service has no Products, Agreements, Customers, P&L or SDK tab.

- **Ask the builder to add it** sends a prepared message into the service's chat: "Add Mynt's vendor service endpoint for <service type>".
- The Build column shows the build each real run tested. A run from before Mynt recorded it reads "Not recorded", unless it is the passing run that stands.
- A transcript leaves out the signing secret, the signature's digest and any credential. A run from before transcripts were kept says so instead of showing an empty one.
- A new build that failed Mynt's test reads "Conformance, new build" and "Didn't pass: removed". Its row opens what happened in words: the build that was serving kept serving.
- **Put online**, **Archive** and **Restore** are for the workspace's owners and admins at the firm that offers the service. Mynt refuses anyone else and says why.

## The product workspace

A financial product has its own workspace at `/products/<id>`, laid out like an app's: the product's chat on the left and its tabs on the right. It opens from the stage folders, from the Build page, and right after a product is created.

### The product's header

The header shows the product's name and stage, then the labelled actions, each opening its sheet:

| Action | What it does |
|---|---|
| **Move to staging** | Opens the approval sheet with what Staging needs |
| **Move to production** | Opens the approval sheet with what Production needs |
| **Move back** | Moves the product to an earlier stage |
| **Archive** | Archives the product |
| **Unarchive** | Brings an archived product back |

What each stage needs and allows is in [Product stages](products.md#product-stages), and archiving in [Archiving a product](products.md#archiving-a-product).

### The product's tabs

Each tab is a list of sections, and each section a table. A section Mynt can't fill says why. Tabs are read live, as an app's are.

| Tab | Sections |
|---|---|
| **Terms** | From the product definition: Terms, Rates, Fees, Limits, Lifecycle events, Servicing policies and Costs |
| **Customers** | Customer segments, and Target market and eligibility, then the product's customers across the apps that use it, by pseudonym, as an app's Customers tab lists them |
| **Risk** | The product's risk register first (**Add risk**, **Review risk**; each risk with its inherent, control and residual scores, and a row opening [the risk's detail](risk.md#a-risks-detail)), then Risk models, Decisioning and underwriting, Covenants, Open breaches, Sales paused by a covenant, and Product health |
| **Compliance** | Sponsorship, Regulatory obligations, Disclosures and documents, and What the next stage needs |
| **Integrations** | Partner hand-offs, Vendor services, Connections and Partner ledger |
| **Apps** | Apps built on this product, each linking to its app workspace |
| **Activity** | Versions, and Stage moves, drift and archiving, then the product's customer events, as an app's Activity tab shows them |

### The product's chat

The chat is the product chat whose draft created the product. A product made without a chat gets a new one. It is kept on Mynt, as the Build page's product chats are. Its slash commands show the tabs (`/terms`, `/customers`, `/risk`, `/compliance`, `/integrations`, `/apps`, `/activity`).

## Licences

Licences (`/licences`) is where builders and licence providers work on their agreements with each other. It has four tabs:

| Tab | Address | What it shows |
|---|---|---|
| **Business Agreements** | `/licences` | Program and data-sharing agreements |
| **MSA** | `/licences?tab=msa` | Master services agreements (MSAs), and a licence provider's agreement templates |
| **SLA** | `/licences?tab=sla` | Service-level agreements (SLAs), with their commitments and breaches |
| **Audit Obligations** | `/licences?tab=audit-obligations` | The oversight audits licence providers run on apps, read-only |

Every tab is open to both roles and shows your side: a licence provider sees its firm's agreements, a builder the selected workspace's, and someone with both roles sees both, each row saying its side.

### Agreements on the first three tabs

Business Agreements, MSA and SLA are one list over their kinds of agreement:

- A full-width search, **Filters** (status, kind where the tab has more than one, scope, and your side when you are on both), a Proposed date range, **Import** (disabled, saying why) and **Export CSV**.
- Columns for the app, the other party, products, kind, scope, status, effective dates, document and actions.
- The tab's own action: **Propose agreement**, **Propose MSA** or **Propose SLA**. Either side proposes. A licence provider may start from one of its templates.
- The other side accepts or declines, and both sign, by e-signature where it is set up. While your own proposal is still proposed, **Change scope** changes what it covers.

A row opens **Review agreement**: a card of the agreement's details, the labelled actions for your side (Accept, Decline, Withdraw, Change scope, Sign, End agreement, Download signed copy), then tabs, each a table: Products and Signatures, and on an SLA, **Commitments** and **Breaches** (with Add commitment, Record breach, Retire commitment and Resolve breach).

Under the MSA table, a licence provider has **Agreement templates**, with **Upload agreement template** and **Retire**.

### Where licence coverage went

The licence table and coverage map are no longer on this page. Licence coverage is on each product's Compliance tab. The old addresses (`/coverage`, `?view=`, `?tab=coverage`, `?tab=licences`) come back to `/licences`, and `?tab=agreements` opens Business Agreements.

The rules behind agreements are in [Agreements](agreements.md), and this page is described from the agreements side in [The Licences page](agreements.md#the-licences-page).

## Marketplace

Marketplace (`/marketplace`) lists standard services from vendors, which Studio calls service providers. Each service is offered under the vendor's standard terms. A workspace subscribes by accepting them: there is no negotiation, the vendor bills directly, and Mynt never bills or holds money for it.

- The list has a full-width search, one **Filters** popover (region, category and service type), **Import** and **Export CSV**, over a table paged 25 rows at a time.
- A row opens its details in a side panel: a card of the key facts, then the tabs Overview, Standard terms, Pricing, Prerequisites, Conformance and Regions, each a table.
- **Subscribe** opens the Subscribe sheet: you pick the apps the service is for, tick that you accept the standard terms, and confirm. Mynt checks again that the terms are the current version and that you are an owner or admin of each app's workspace.

See [The marketplace and standard terms](vendors-and-marketplace.md#the-marketplace-and-standard-terms).

## My services

My services (`/vendor`) is a vendor's own area, shown only to accounts with the vendor role.

- **The onboarding checklist** is a card at the top: the firm's steps, then each service's. Every step has its status in words, what it waits on, and a labelled button where Studio can do it: **Create service**, **Edit service**, **Run conformance**, **Set standard terms** or **List service**. Steps only Mynt can do say what they wait for.
- **The firm's services** are a list below it: a full-width search, **Import**, **Export CSV** and **Create service**, over a paged table.
- A service opens its details: a card with its labelled actions, then the tabs Conformance runs, Terms versions and Subscribers, each a table.

See [Onboarding a vendor](vendors-and-marketplace.md#onboarding-a-vendor).

Services built on Mynt are listed here too, marked "Built on Mynt". Such a row opens the service's workspace at `/services/<id>`; other rows open their details as before. A **Requested service types** table shows the status of each service type you asked Mynt for, with a **Request a service type** button.

## My firm

My firm (`/firm`) is a regulated firm's own area. It is shown only to accounts Mynt granted the licence-provider role, with standing at their firm. A Mynt admin's roles imply the role without a firm, so an admin sees My firm only when the role was also granted.

From top to bottom:

- **The firm's card**: its status, regions, LEI, FinCEN MSB registration number, NMLS ID, whether it can sponsor now, and its firm id to share with builders. One line says where the real-company check stands, in words with a mark, and when the registers were last asked. **Set firm facts** opens a sheet for the three identifiers. The firm's other identifiers are kept as they are, and its legal name is Mynt's to correct.
- **The onboarding checklist**, "Getting ready to sponsor": every step has its status in words, what it waits on, and a labelled button where Studio can do it (**Set firm facts**, **Register licence**, **Add party**, **Review request**). Steps only Mynt can do say what they wait for.
- **Six tabs**, each a list: a full-width search, **Import** (disabled, saying why), **Export CSV** and the tab's own action, over a paged table.

| Tab | Address | Shows | Actions |
|---|---|---|---|
| **Licences** | `/firm` | The firm's licences: type, regulator, where it was issued, number, dates, status in words, where it covers, sponsorships under it | **Register licence**: the licence type from the regulatory model for the firm's regions, its number, the state where the type is issued per state, and its dates |
| **Sponsorship requests** | `/firm?tab=requests` | Requests waiting for a decision, then approved sponsorships: product, component, builder, where asked and approved | **Review request** on a waiting one (Approve sponsorship or Decline request, with a note); **Revoke sponsorship** on an approved one, with a reason |
| **Sponsored products** | `/firm?tab=sponsored` | Every approved sponsorship: the product and whether it is live or drifted, the component, the builder, the licences and where. Read-only | |
| **Roster** | `/firm?tab=roster` | Required roles nobody fills, then the parties and what each fills | **Add party**, also on each unfilled role's row; **End party** |
| **People** | `/firm?tab=people` | Licence providers, other members, accounts waiting to be accepted, and people invited who haven't signed in | **Decide** on a waiting account (Accept member or Decline member) |
| **Notices** | `/firm?tab=notices` | What changed at the firm, newest first. Read-only. Opening the tab marks them read | |

Review request says so when the real-company check hasn't passed: Approve sponsorship is off, with the reason, and Decline request still works.

Mynt acts for the caller's own firm in every one of these, and Studio's routes check that a sponsorship, licence, party or member request belongs to that firm before they send anything. Mynt's refusals are shown in its own words: an admin account can't revoke a sponsorship or decide who joins, even one that belongs to the firm.

Still done with the Model Context Protocol (MCP) tools: a party's qualification facts, a covenant breach on a revocation, the partner kit and the firm's webhooks. Agreement templates are on [Licences](#licences).

See [Onboarding a regulated firm](licence-providers.md#onboarding-a-regulated-firm).

## Audits

Audits (`/audits`) sorts the workspace's records into five tabs. Each is its own table with one toolbar row: a full-width search, the tab's filters as compact controls, and **Export CSV**. A filter that is on shows on its control ("Status · overdue").

| Tab | Address | What it shows |
|---|---|---|
| **App security** | `/audits` | Build audits and their findings, program gate results and vulnerability flags, with severity and status |
| **Licence obligations** | `/audits?tab=obligations` | Each licence's regulatory obligations for the products it covers: met, at risk or overdue, with evidence |
| **Agreement audits** | `/audits?tab=agreements` | The oversight audits licence providers run on the workspace's apps under program agreements |
| **Financial activity** | `/audits?tab=financial` | Money movements, live transactions, liquidity commitments and withdrawals, rail use and refusals |
| **Workspace activity** | `/audits?tab=workspace` | Membership, roles, keys and settings |

App security, Financial activity and Workspace activity are the workspace's audit trail by class. Mynt filters them by kind, member, app and date range, a page at a time.

### Licence obligations

Each row is one obligation in the regulator's own terms: the licence provider by name, the regulator and licence type, a status (met, at risk, overdue or unknown, as a dot and the word), the reason an unknown one is unknown, a due date and a summary of the evidence. It filters by licence provider, regulator, status and product. When any agreement audits are overdue it shows a line with **Show overdue agreement audits**.

### Agreement audits

Agreement audits are a tab of their own so that the regulator's obligations keep their register's schema.

- Rows: the agreement, the app, the audit with its cadence, its kind, due date, status in words (with "Overdue" beside it when it is past due and not closed) and findings ("1 open of 2").
- Filters: agreement, counterparty, app, kind and status. The date range is the due date. `?agreement=<id>` opens the tab filtered to one agreement.
- A row opens a sheet: a card of the audit's details, your actions as labelled buttons, then the tabs Findings, Evidence and History.

| Who | Actions |
|---|---|
| A licence provider | **Open audit**, **Record finding**, **Resolve finding**, **Pass**, **Fail**, **Waive**, and **Add audit requirement** in the toolbar |
| The app's owners and admins | **Submit evidence** (an `https` link with its SHA-256) and **Respond to finding** |

The rules are in [Oversight audits](agreements.md#oversight-audits) and [Compliance and the audit trail](workspaces-and-sign-in.md#compliance-and-the-audit-trail).

## Earn

Earn (`/earn`) is for liquidity pools. Builders and liquidity providers see it. It is laid out like an app's workspace: an assistant on the left and tables on the right.

One line sits under the composer: "Not investment advice · Mynt never holds your funds". Amounts are US dollars.

### The assistant

The assistant starts as "What do you want to earn?" with example chips. It reads only what you may see (pools, their health, your positions and withdrawals) and is never able to move anything.

- It can show matching pools in the Pools tab.
- It can draft a commitment or a withdrawal. A draft is only a card. Nothing is sent until you click **Review** and then **Approve**.
- **Past conversations**, the round button at the chat's top right, lists your earlier Earn conversations, newest first, with **New conversation** at the top. They are kept on Mynt for you (at most 200), so they reopen in any browser.
- Its slash commands are `/pools`, `/strategies`, `/history` and `/new` for everyone; `/invested`, `/commit` and `/withdraw` for liquidity providers; `/my-pools` and `/propose` for builders.

Without a model configured, the assistant says "AI is not configured" and the tables still work.

### The tabs in Earn

| Tab | Address | Who | What it shows |
|---|---|---|---|
| **Pools** | `/earn?tab=pools` | Everyone on Earn | Every pool open to you, with a **Matched · All · Invested** switch |
| **My pools** | `/earn?tab=my-pools` | Builders | Your firm's products' pools |
| **My strategies** | `/earn?tab=my-strategies` | Everyone on Earn | What the assistant drafted, each with its approval status, **Review** and **Decline** |

Each tab has one toolbar row: search, one **Filters** button counting what is picked ("Filters · 2", with **Clear all** in its popover), **Export CSV** and the tab's action.

**Pools.** Each row shows the pool's product line, state, lock-in or notice period, minimum reserve, verified health, whether it is sandbox or cleared for real money, and its commitment limits. Yield reads "Not available yet", because Mynt doesn't measure it. A liquidity provider never sees its own firm's pools here.

- **Commit capital** takes dollars and the US state the capital moves from. It is disabled, with the reason, outside the pool's limits, before approval, while the pool is paused or closed, and for a real pool that isn't cleared ("Sandbox only — not yet cleared for real commitments").
- A row where you hold a position shows **Your position** (settled), queued and paid amounts, and any withdrawal requests still waiting. **Invested** lists only those pools.
- **Details** opens a sheet with the position's committed, settled, queued, paid and available amounts, and your firm's withdrawal requests with their place in the queue, earliest payment date and why each waits.
- **Withdraw** opens **Request withdrawal**, which shows the notice period, and that payment is first in, first out and only as far as the latest verified health snapshot keeps the pool above its minimum reserve.

**My pools.** Each pool shows its state (proposed and awaiting the licence provider's approval, sandbox, sandbox only until cleared, or cleared), status, rails, minimum reserve, notice period, commitment limits, latest health snapshot and withdrawal queue length. The **Approval** column shows its steps: Proposed, Sponsor approved, Admin approved (skipped for sandbox), Open. Mynt doesn't show a pool's capital to its builder, so that column says so. **Propose pool** is offered only on a component an approved licence provider sponsors.

### Approvals

Approvals look the same everywhere: a status as a dot and its words ("Needs your approval", "Sign in wallet", "Sending…", "Sent", "Declined", "Failed"), and steps. **Review** opens the approval sheet: the steps, a summary of what will happen (amount, pool, terms, the wallet, and the reserve and notice effects), then **Approve**, which sends it once, and **Decline**.

### The wallet picker

The wallet picker sits in the composer's toolbar. It lists your verified linked wallets with their devnet USDC and SOL balances, or "Not measured". **Connect wallet** lists the wallets found in this browser; connecting signs nothing. **Link wallet** goes to your account page. The choice is remembered in this browser.

### On-chain deposits and withdrawals

A pool with an on-chain treasury shows "On-chain treasury" and **Devnet**. Studio offers on-chain deposits on devnet only.

1. A draft for the pool names your wallet and shows **Deposit from** that wallet (or, for a withdrawal, **Withdraw to** it).
2. Clicking it asks Mynt to prepare the transaction. The card shows Mynt's own summary: pool, amount, wallet, lock-in, notice and expiry.
3. **Sign in** your wallet hands the unsigned transaction to your own browser wallet, which must be connected to exactly the chosen linked wallet. Your wallet signs and sends it. Nothing in Studio signs.
4. The card shows the signature and follows the transaction until it is confirmed, then reads positions and balances again.

Other things the card says:

- **Unverified build**, when the pool's treasury program isn't a build Mynt verified.
- **Deposits paused: approvers changed**, when Mynt flagged that the treasury's approvers changed on chain. Deposits to it are refused.
- "Refreshing…", when the transaction was prepared more than 45 seconds before signing and is prepared again. It is signed only if Mynt's new summary is the same; otherwise the new summary is shown to confirm.
- Mynt's refusals in plain words, with the date Mynt names for a deposit in review or locked in.

An on-chain position shows what is held, queued and available, then each deposit on its own line with when it unlocks. **Withdraw** on an available deposit opens an amount in USDC and the same flow, for that deposit only.

How pools, the queue and treasuries work is in [Liquidity pools and on-chain treasuries](liquidity-and-treasury.md).

## Settings

Settings (`/settings`) is the selected workspace's page. It has five tabs, each a table with one toolbar row (a full-width search, labelled actions and the tab's own action), paged 25 rows at a time.

| Tab | Address | What it shows and does |
|---|---|---|
| **Members** | `/settings` | The workspace's members. Owners and admins invite by email (**Invite member**, as admin or member), change roles and remove members. Everyone else sees the list only. Ownership isn't changed from here |
| **Invitations** | `/settings?tab=invitations` | Pending invitations, which owners and admins withdraw (**Withdraw**). Mynt shows them only to owners and admins |
| **Apps** | `/settings?tab=apps` | Every app in the workspace with its stage, owner, last build and links |
| **Repositories** | `/settings?tab=repositories` | Your own connected GitHub repositories, each with its approval and note, and **Connect repository** |
| **Entities** | `/settings?tab=entities` | The legal entities the workspace acts for, with **Link entity**. Each opens its own page; see [Entities](#entities) |

There is no General tab. Renaming and archiving a workspace are in [the workspace switcher's menu](#the-workspace-switcher). An unknown tab in the address, or the old General tab (`?tab=settings`), opens Members. The old addresses `/workspace` and `/members` open Settings.

E-signature is not set up here. It is in the platform admin, under Platform settings; `/settings?tab=esign` redirects there.

The rules are in [Members and invitations](workspaces-and-sign-in.md#members-and-invitations), [Repositories](apps-and-builds.md#repositories) and [Legal entities](entities.md).

### Entities

The **Entities** tab lists the legal entities (firms) the workspace acts for. Each row shows the entity's name, legal form, how many documents it has, how many expire soon or have expired, its secretarial obligations overdue or due, and your access: Keeps its records, Reads its records, or Listed only. A count Mynt doesn't give says "Not measured", never 0, and an entity you can't read says "Not shown to you".

- **Link entity** links your own firm. You must be an owner or admin of the workspace and a member of the firm. A Mynt admin can link any firm by its id.
- A row's ⋯ menu has **Open** and, for owners and admins, **Unlink from workspace**. Unlinking deletes nothing.
- A click on a row you can read opens the entity's page.

The entity's page (`/settings/entities/<id>`) has a metadata card on top: legal form, incorporation, identifiers, status, document and secretarial totals, the workspaces linked to it, and what you may do. Under it are four tabs. Each tab is a read view; every change is a labelled button or a ⋯ menu item that opens a sheet.

| Tab | Address | What it shows and does |
|---|---|---|
| **Documents** | `/settings/entities/<id>` | The entity's drive. See below |
| **Secretarial** | `?tab=secretarial` | Its secretarial calendar. See below |
| **Licences** | `?tab=licences` | The licences the firm registered, read-only. What they cover for its products stays under [Licences](#licences) |
| **Members** | `?tab=members` | The firm's members, read-only. Mynt's admins add people to a firm |

**Documents** is a drive browser:

- A breadcrumb from the entity's name down to the folder you're in.
- One toolbar row: a search across the whole drive, Filters by document type and expiry, **Show deleted**, **New folder** and **Upload**. The last three are for owners and admins of a linked workspace.
- One table that scrolls inside its own box. The folder's subfolders come first, then its documents, each with name, type, effective date, expiry, size, version, who uploaded it and when. A folder shared with sponsors has a share mark.
- A folder's ⋯ menu: Open, Rename, Move, Share with sponsors (or Stop sharing), Delete.
- A document's ⋯ menu: View details, Open in a new tab (a preview, for PDFs and images), Download, Change details, Rename, Move, Delete. A deleted item has Restore.
- A click on a document opens its details: its facts and every version, each with Open and Download.

**Upload** takes a dragged file or **Choose file**, with the document type, effective and expiry dates, and the obligation it evidences. It checks the file's type and size against this Mynt's limits first. A file named like one already in the folder becomes its next version. Delete is a confirmation that says the item can be restored, and only a Mynt admin deletes for good.

Open and Download go through the studio's route, which sends the browser to a link Mynt made for that one document. The link stops working within minutes. Uploads go from the browser to the studio's server, which sends the bytes to the link Mynt made for that one upload. When this Mynt has no storage or no malware scanner set up, a line under the toolbar says so.

**Secretarial** is the entity's corporate housekeeping, kept apart from its products' compliance:

- Totals by status: Overdue, Due, Upcoming, Done and Not applicable. A total Mynt doesn't give says "Not measured".
- One table: each obligation's name, authority, how often, next due date, status in words, who's responsible, when it was last done, and its evidence. A search, Filters by status and type, and a Next due date range with the future presets (This week, Next 30 days, and so on).
- **Add obligation** opens a sheet. You pick a type from Mynt's catalogue; the sheet says Mynt states no law, and you fill in the authority, jurisdiction, how often, the due-date rule, the next due date and who's responsible.
- A row's ⋯ menu has View details, Mark done, Change, Mark not applicable (or applicable) and Remove from calendar.
- **Mark done** takes the date and evidence picked from the entity's own documents.

Overdue obligations show in the workspace's attention list and never block a promotion. A product's Compliance tab shows only the product's compliance.

## Platform admin

The platform admin (`/platform`) is for Mynt admins only. It has its own layout, not Studio's: its own sidebar with nine sections (Overview, Workspaces, Regulated firms, Vendors, Audit trails, Risk models, Risk register, Agent benchmarks and Platform settings) and **Back to Studio** at its foot. Licences are reviewed inside Regulated firms, on its Licences tab (`/platform/firms?tab=licences`).

In Studio, only accounts Mynt says hold the `admin` role get the **Platform admin** entry above their name in the sidebar. For everyone else `/platform` is a 404.

A regulated firm's page also has **Documents** (its drive, read-only, with Open and Download) and **Secretarial** (its calendar and totals, read-only) tabs; see [Regulated firms section](platform-admin.md#regulated-firms-section).

Mynt admins have no access to end customers' data. The platform admin has no Customers section or tab, and an app's or a product's Customers tab refuses an admin like any outsider unless they are, in their own right, an owner or admin of the app's workspace, a member of the product's firm or of a sponsoring licence provider (see [Who reads it](runtime-api.md#who-reads-it)).

Each section is described in [The platform admin in Studio](platform-admin.md#the-platform-admin-in-studio). Its tables all follow [the same layout](platform-admin.md#its-tables): they fit the page without scrolling sideways, in a box of the page's remaining height whose rows scroll inside it under a header row that stays put, a row holds a short name, a status and one or two facts, a click on a row opens its details, and a row's actions are one actions menu at its end. Four of its pages:

| Page | What it is |
| --- | --- |
| `/platform/risk-register/<id>` | One risk in full: Mynt's own, or an app's or a product's opened from the register's table (read-only). See [A risk's detail](risk.md#a-risks-detail) |
| `/platform/risk-models/<id>` | One of Mynt's risk models, with its health in words and the risks linked to it |
| `/platform/benchmarks` | [Agent benchmarks](platform-admin.md#agent-benchmarks-section): three tabs, Runs, Task sets and Records, each one table, with **Start run**; a run opens at `/platform/benchmarks/<id>` with four tabs, Tasks, Failures, Cost and Compare |
| `/platform/settings` | [Platform settings](platform-admin.md#platform-settings), four tabs that are each one table: Key vault, Operational settings, E-signature and Risk grading |

## Docs and search

### Docs

The **Docs** button in every header opens `/docs`: Mynt's documentation, built from this repository's Markdown and from the server's own tool list. It is public, so it opens without signing in. Signed in, it shows inside Studio's sidebar and header.

`/connect` is the docs' page for connecting your own MCP client to Mynt, with a picker for the client you use.

### Search

The header's search box ("Search...", with its ⌘K key; an icon button named Search on a phone) opens the command bar. So does Cmd+K, or Ctrl+K.

- With nothing typed it lists Studio's pages, the workspace's apps and your financial products, each under its section's heading, and a **Members** and an **Audit actions** entry that open their own lists.
- Typing finds any of them, and also what sits under them: an app's tabs (shown as "the app › the tab"), members and audit actions.
- Arrow keys move, Enter opens, Esc closes (or steps back out of a list). The bar's foot says so.
- Mynt admins also find the platform admin's sections there.

Search has a **Services** group, beside apps and products, and finds a service's tabs by what they hold.

### Ask AI

Type a question in the command bar and **Ask AI** is the first result: a few words, or one word ending in a question mark, of at least 6 characters. Enter closes the bar and opens the Ask AI panel with that question already asked.

**The panel** is a fixed size: 60% of the screen's height and a third of its width, centred, and never narrower than 22rem. Below the `sm` breakpoint (640px) it fills the screen. It has a header (**New chat**, close), the conversation, which scrolls, and the question field pinned at the foot.

- **Asking.** Enter sends and Shift+Enter starts a new line. The field grows to five lines and takes 400 characters, with a count near the limit. While an answer is coming, **Send** is **Stop**.
- **Follow-ups.** Each new question is answered with the conversation so far (the last 20 turns, as text). **New chat** clears it. The conversation is kept in memory for the visit: close the panel and the bar offers "Ask AI: back to the conversation". Nothing is kept after you leave the page.
- **Steps.** Above each answer, one line says what Ask AI is doing ("Reading apps and their stages…") and then what it took ("Used 3 reads · Thought for 6s"). It opens into the steps in order: the model's thinking as it wrote it (nothing is shown when the model returned none), and each read with its name in words, the tool's name, its arguments, whether it is running, done or failed (with Mynt's message), how long it took and what it returned ("4 apps"). **Show result** opens the read's reply as JSON, cut to 4,000 characters, with anything that looks like a secret replaced.
- **Citations.** Every statement of fact cites a numbered source. A source is the record the fact came from where Studio has a page for it (an app, an audit action's filtered trail), and otherwise the page that holds the read. Each answer numbers its own sources. A citation is a small chip: hover or focus shows the source's title and when it was read, and a click opens it and closes the panel. The sources are listed under the answer. A citation with no source is dropped, and an answer with a statement that cites nothing says "Some statements have no source." Nothing is added to the answer for it.
- **Copy answer** copies the answer's text. **Ask again** re-asks the last question in its place.
- The answer follows the stream as it is written. Scroll up and it stops following; **Jump to latest** brings it back.
- Ask AI reads through Mynt's tools as you, never with an app key, and only with read tools.
- Secrets are replaced with `[hidden]` before anything leaves Studio's server. The model is handed each read with values under secret-named keys and anything shaped like a key or token replaced, never Mynt's reply as sent. Its answer and its thinking are scrubbed again as they stream, a secret split across pieces included, and so is the final answer.
- Questions and answers are never logged, and the conversation is never stored: the browser sends it again with each follow-up.
- You may ask 20 questions an hour, one at a time; a follow-up is a question. Past that it says so.
- The answer comes from the first model that answers: the configured model, then the fallback model.
- With no model configured the bar has no Ask AI entry, and search keeps working.

The platform admin's search has its own Ask AI, for Mynt admins. See [Search and Ask AI](platform-admin.md#search-and-ask-ai).

## Adding things

Every add, create, link, register, invite and upload in Studio works the same way. It follows GitLab's Pajamas design system: its [drawer](https://design.gitlab.com/components/drawer), [forms](https://design.gitlab.com/patterns/forms), [saving and feedback](https://design.gitlab.com/patterns/saving-and-feedback), [empty states](https://design.gitlab.com/patterns/empty-states) and [modal](https://design.gitlab.com/components/modal) guidance. Pajamas is the guidance only; the components are shadcn's (`components/form-drawer.tsx`).

- **A drawer, with the list still behind it.** The button that opens it names what it adds ("Add obligation", "Register regulated firm", "Link entity"), and the drawer has the same title. One optional line explains it. The fields are one column that scrolls. The footer stays at the bottom: the action first, then **Cancel**.
- **Labels on top.** Every field is required unless its label says "(optional)". Help text sits under the label, and an error sits under the field. Notes and reasons are multi-line.
- **The action is never greyed out to say something is missing.** Pressing it checks every field, shows each error on its field and moves to the first one. A field is also checked when you leave it, then again as you fix it. If Mynt refuses, the message goes on the field it names, or above the form.
- **Keys.** ⌘ or Ctrl+Enter sends from anywhere in the drawer. Enter sends from a one-line field, but never from a multi-line field or a list's search. The first field has the focus when the drawer opens, and the focus goes back to the button when it closes.
- **Nothing is lost by accident.** Closing a drawer with changes in it (Escape, a click outside, ✕ or **Cancel**) asks **Discard changes?** first. Leaving the page asks too. Nothing is saved by itself: financial data is never saved automatically.
- **While it sends**, the action shows a spinner, and pressing it again does nothing, so nothing is added twice.
- **After adding.** If the new item shows in the list behind, the drawer closes and the list refreshes. The new row is shaded for a moment, and a message says what was added ("Obligation added") with **View**. If the list won't show it (a search, a filter or paging hides it), the drawer stays open with a success note and a link to it. Lists that are often filled in one sitting (obligations, risks, service types) offer **Add another**, which keeps the drawer open and empty. The fields start empty every time the drawer opens.
- **Pick, never paste.** Choosing a firm, a risk, or what someone joins is a list you can search, never an id to paste.
- **An empty list** has a short title, one sentence and the same button as its toolbar. A search that hides every row says "No results found", with no button.
- **Invite member** is the same drawer everywhere it's offered: an email, then the role.
- **Creating a product is a chat, never a form.** Every **Create product** button opens the product chat, with what the button knew in its composer. See [Creating a financial product by chatting](#creating-a-financial-product-by-chatting).

## Type and icon sizes

Studio and the sample chat each keep one small scale, so a role always has the same size on every page. In Studio the sizes are Tailwind's (`text-xs` is 12px, `size-4` is 16px); a new page picks the role, not a size. Nothing is smaller than 12px, and nothing uses a pixel or rem size outside the scale (`test/type-scale.test.ts` checks).

| Role | Studio | Sample chat |
|---|---|---|
| Page title (the header's name) | 16px medium (`text-base font-medium`) | 20px (the brand) |
| Welcome heading on an empty chat | 24px, 30px from `md` (`text-2xl md:text-3xl`), the only display size | `clamp()` from 22–28px |
| An entity's title on its detail card | 18px semibold (`text-lg`) | 18px |
| A headline figure (the dashboard's KPIs) | 24px semibold; a figure in a stat strip (P&L, Earn) 18px | `clamp()` from 28px |
| Sheet, dialog and card title | 16px semibold | 16px |
| Section heading | 14px semibold (`text-sm font-semibold`) | 18px |
| Body, table cells, buttons, tabs, menu and sidebar items, chat messages | 14px (`text-sm`) | 15–16px (16px in every input) |
| Helper and muted text, labels, badges, table captions, tooltips, keys (⌘K) | 12px (`text-xs`) | 12–13px |
| Code | 12px in blocks and tool names; inline code is 0.85em of its text | 13px blocks, 14px inline |
| Markdown in a chat message | headings 18, 16, then 14px semibold | |

Docs pages keep Fumadocs' own typography.

| Icon | Size |
|---|---|
| In a button, menu item, sidebar item, tab or table action | 16px (`size-4`, what `Button`, the menus and the sidebar give an unsized icon) |
| Beside 12px text (a composer chip, a status with its words, a badge's chevron) | 14px (`size-3.5`); 12px inside a badge |
| A floating button on a phone, an empty state or a loading placeholder | 20–24px (`size-5`, `size-6`), and nowhere else |

Every icon-only button is 32px (`size-8`): the sidebar toggle, the rail's buttons, a row's actions, the chat's copy and send. A smaller mark inside a line of text (Earn's info mark) keeps a 32px target around it. Icons are sized with `size-*`, never `h-* w-*`.
