# Workflow briefs

Each file here is the task a Mynt workflow run (`core/src/workflow-runs.ts`) hands the coding agent as a build's
goal. They are plain, factual briefs, not skills: the runner reads the file for its workflow, fills each
`{{placeholder}}` with facts Mynt computed itself (verified findings, failing checks, required disclosures), and
starts a build with the result, continuing from the app's latest build.

The agent never decides whether the work is done. Mynt does: its own verification of the build, its staging code
review, its promotion checks. A brief says what to change; Mynt's judge says whether it changed.

Placeholders every brief may use: `{{app}}` (the app's name and id), `{{round}}` (this round of the run, from 1),
`{{max_rounds}}`. The others are named in each file. A placeholder Mynt has no fact for is filled with "None".
