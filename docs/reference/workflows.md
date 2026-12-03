# Workflow commands

A workflow is a multi-step job on one app or service, started from the builder chat with a slash command (`/infosec-loop`, `/audit-fix`, …). Mynt's coding agent does the work in builds. Mynt judges each round itself. The run ends when Mynt's own check passes, never when the agent says it's done.

The runner is `core/src/workflow-runs.ts`. The workflows are in `core/src/workflow-defs.ts`. What the coding agent is asked to do in each one is a plain brief in its workspace folder, `core/workspaces/coding-build/workflows/<kind>.md`.

## How a run works

A run is a list of steps, in order. A step is one thing Mynt did for the run:

| Step | What it is |
|---|---|
| `build` | A build Mynt started for the run, continuing from the app's latest build. The coding agent works in its sandbox, then Mynt verifies the build in a clean one, as for any build. |
| `review` | A staging code review Mynt asked for, of a verified build. |
| `hosting` | A read of the app's machine: its status or its latest logs. |
| `judge` | Mynt's judgement of the build or review before it: pass or not, and how many problems are left. |
| `signoff` | A sign-off Mynt asked Mynt's admins for. |
| `pack` | Evidence Mynt put together for a person. |
| `person` | The run went on after waiting for a person: Mynt's records changed since it stopped. |

Every step links the build, review or command it made, says what went in and what came out, and, for builds and reviews, what it cost as Mynt measured it.

A round is one fix build. After each round Mynt judges the result, and the run goes on, or ends:

- **Passed:** Mynt's judge passes. The run ends `succeeded`.
- **Cap:** too little of the run's cap is left for the next build or review. The run ends `capped`.
- **Rounds:** the run has started all its fix rounds. The run ends `capped`.
- **No progress:** Mynt counted more problems than the round before, or the same ones. The run ends `failed` rather than spend more.
- **Can't judge:** Mynt can't judge from what it has, for example a review that didn't complete, or a build stopped by something on Mynt's side. The run ends `failed`, saying why.
- **Waiting for a person:** the run reached an action only a person takes. It stops at `waiting_for_person`, naming the exact labelled action.
- **Stopped:** someone stopped it. The build or review under way stops with it.

The statuses are `queued`, `running`, `waiting_for_person`, `succeeded`, `stopped`, `failed` and `capped`.

## Who judges

Mynt does, from its own records:

- A build counts when Mynt's verification passed it in a clean sandbox: its readiness checks and the independent audit.
- A finding counts when Mynt's staging code review found its quote in the source, at the file and line given.

The agent's own report is advice. It never decides whether a round passed.

## What a run never does

A run never deploys or puts anything online, never promotes or demotes the app, never signs or approves anything, and never unpublishes anything. Those stay labelled actions a person confirms.

## The workflows

| Command | What it does | Mynt's judge | Who may start it |
|---|---|---|---|
| `/infosec-loop` | Asks for a staging code review of the newest verified build. The coding agent fixes the critical and high findings Mynt verified, in a new build. Mynt verifies the build and reviews it again. | Mynt's staging code review is complete, with no critical or high finding. | Owners and admins (each round asks for a staging code review) |
| `/audit-fix` | Reads the latest build's failing readiness checks, its independent audit's critical and high findings and its image scan. The coding agent fixes what the app's code can fix. Lists what only Mynt or a person can fix, such as a secret in the repository's history. | Mynt's verification of the new build: every check the app's code can fix passes. | Any member |
| `/test-loop <area>` | The coding agent writes or extends tests for the area named. Mynt runs them in its clean sandbox. | Mynt's own `tests` check passes. | Any member |
| `/secrets-sweep` | The coding agent removes key-shaped values, and any way the app could hold Mynt's app key or forward callers to Mynt's server-side routes. | Mynt's secrets scan passes, and its staging code review answers the secrets and Mynt-server-route items with no finding. | Owners and admins (it asks for a staging code review) |
| `/compliance-signoff` | Checks each product's required disclosures, the actions the app declares against each product's permitted actions, and the licences where the app serves. The coding agent fixes what code can fix. Mynt assembles a sign-off pack and asks a Mynt admin to sign (`request_promotion_signoff`). | Mynt's disclosures check of the verified build. A Mynt admin signs; Mynt's checks and the agent never do. | Owners and admins (it asks for a sign-off) |
| `/disclosure-check [fix]` | Reports whether each product's required disclosures are in the app's source. With `fix`, one round to add the missing ones. | Mynt's disclosures check. | Any member |
| `/risk-assess` | The coding agent drafts risk register entries from what the app does, its products and Mynt's risk models. | Mynt keeps only drafts with the register's own fields and ranges that aren't on the register already. Nothing is added until an owner or admin accepts it. | Any member (accepting a draft: owners and admins) |
| `/production-ready` | Runs every Production check. The coding agent fixes what code can fix. Lists what needs a person, in order, each with its labelled action. | Mynt's Production promotion checks: every check a build can fix passes. | Any member (the person's steps: owners and admins) |
| `/go-live` | Walks the app from Idea to Staging to Production. At each step it runs the checks and fixes, then stops and shows the next labelled action: Move to staging, Put online, Request production review, Request sign-off, Move to production. It goes on by itself once Mynt sees that step done. | Mynt's promotion checks for the next stage. | Owners and admins |
| `/incident` | For an app that is online: reads its status, its latest logs and Mynt's hosting record. The coding agent diagnoses the problem and proposes a fix build. Nothing is deployed. | Mynt's verification of the fix build. A person decides whether to put it online. | Any member |

`/infosec-loop` and `/secrets-sweep` ask for staging code reviews, so they are for an app that is an idea or in Staging. `/incident` is for an app that is online on Mynt's hosting. The other workflows need the app to have a build.

### What a build can fix, and what needs a person

`/production-ready` and `/go-live` split the promotion checks in two. A build can fix: `build_verified`, `audit_passed`, `audit_findings` and `app_runs`. Every other failing check needs a person, and the run names the action:

| Check | The person's action |
|---|---|
| `hosting_healthy` | Put online |
| `production_code_review` | Request production review |
| `licences` | Set target states and licences |
| `program_agreements` | Open Agreements |
| `admin_signoff` | Request sign-off |
| `signed_images` | Ask a Mynt admin |

### Waiting for a person

`/go-live` and `/compliance-signoff` stop at `waiting_for_person` when the next step is a person's. The run shows the exact labelled action. It looks at Mynt's records again every minute. When they have changed (the app moved stage, a build went online, a check passed), it adds a step to its timeline and goes on. A run nobody acts on for 14 days ends, `stopped`.

### What some workflows can't do yet

- **Screenshots.** Mynt has no facility to screenshot a build's preview. `/compliance-signoff`'s pack says so; whoever signs opens the preview.
- **Accepting risks.** `/risk-assess` drafts; the risk register has no draft status, so each draft is shown for an owner or admin to add with `add_risk`, or to drop.
- **Fixing the app's record.** The actions an app declares and its declared disclosures are its record, not its code. `/compliance-signoff` lists them for an owner or admin to edit.

## Limits

Every run has a cap and a number of fix rounds, shown before it starts and kept from then on.

| Setting | Default | Range | What it limits |
|---|---|---|---|
| `WORKFLOW_RUN_CAP_USD` | 40 | 1 to 500 | What one run may spend: its builds and staging code reviews, as Mynt measured them |
| `WORKFLOW_MAX_ROUNDS` | 3 | 1 to 10 | The fix rounds (builds) one run may start |
| `WORKFLOW_WORKSPACE_MONTHLY_USD` | 200 | 1 to 50,000 | What a workspace's runs may spend per calendar month. A run that hasn't ended counts at its cap |

A build is started with at most what is left of the run's cap, and never more than `BUILD_CAP_USD`. A staging code review is asked for only when its own cap (`STAGING_REVIEW_CAP_USD`) fits in what is left.

A run's builds also count against the developer's and the workspace's build budgets, and its reviews against the workspace's staging review allowance, as any build or review does.

One run per app runs at a time. A run doesn't start while a build of the app is going.

## Who does what

- Any member of the app's workspace reads its runs.
- Members start the workflows that only build or read. Owners and admins start the ones that ask for staging code reviews or a sign-off, and `/go-live`.
- Whoever started a run stops it, and so do the workspace's owners and admins.
- A run acts with the access of whoever started it. If they leave the workspace, the run stops.
- Mynt admins read and stop runs in any workspace. They don't start builds in someone else's app.

Starting, stopping and the end of every run are in the audit trail (`start_workflow_run`, `stop_workflow_run`, `workflow_run_finished`). The builds and reviews a run starts are audited as their own actions, naming the run.

## The tools

| Tool | What it does |
|---|---|
| `start_workflow_run` | Starts a run: `app_id`, `kind`, and `args` (`area` for `/test-loop`, `fix` for `/disclosure-check`) |
| `get_workflow_run` | One run, with its step timeline, spend, rounds, why it ended and the next action |
| `list_workflow_runs` | Runs, newest first; every workflow with its judge and what it never does; the limits a run started now would have |
| `stop_workflow_run` | Stops a run that hasn't ended, and the build or review it has under way |

## The briefs

Each workflow's brief is a plain Markdown file in `core/workspaces/coding-build/workflows/`. It says what to change and what not to touch. The runner fills its placeholders (`{{findings}}`, `{{checks}}`, …) with facts Mynt computed, scrubbed of anything key-shaped, and starts a build with the result as its goal. The briefs are task text, not skills: the coding agent's skills stay the vendored ones in its workspace.

## In Mynt Studio

The builder chat lists the workflows under **Workflows** when you type `/`, beside the conversation commands (`/plan`, `/ship`, `/stop`, `/clear`, `/resume`) and `/help`. A workflow command opens a confirmation sheet first, with the workflow's judge, cap, rounds and what it will never do. A run shows in the chat as a live timeline card, and in the app's Activity tab. See [Mynt Studio: the chat](studio.md#the-chat).
