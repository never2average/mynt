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

`/infosec-loop` and `/secrets-sweep` ask for staging code reviews, so they are for an app that is an idea or in Staging. The other workflows need the app to have a build.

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
- Members start the workflows that only build. Owners and admins start the ones that ask for staging code reviews.
- Whoever started a run stops it, and so do the workspace's owners and admins.
- A run acts with the access of whoever started it. If they leave the workspace, the run stops.
- Mynt admins read and stop runs in any workspace. They don't start builds in someone else's app.

Starting, stopping and the end of every run are in the audit trail (`start_workflow_run`, `stop_workflow_run`, `workflow_run_finished`). The builds and reviews a run starts are audited as their own actions, naming the run.

## The tools

| Tool | What it does |
|---|---|
| `start_workflow_run` | Starts a run: `app_id`, `kind`, and `args` (`area` for `/test-loop`) |
| `get_workflow_run` | One run, with its step timeline, spend, rounds, why it ended and the next action |
| `list_workflow_runs` | Runs, newest first; every workflow with its judge and what it never does; the limits a run started now would have |
| `stop_workflow_run` | Stops a run that hasn't ended, and the build or review it has under way |

## The briefs

Each workflow's brief is a plain Markdown file in `core/workspaces/coding-build/workflows/`. It says what to change and what not to touch. The runner fills its placeholders (`{{findings}}`, `{{checks}}`, …) with facts Mynt computed, scrubbed of anything key-shaped, and starts a build with the result as its goal. The briefs are task text, not skills: the coding agent's skills stay the vendored ones in its workspace.
