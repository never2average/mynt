Diagnose what is wrong with {{app}} while it is online, and fix it in a new build. Don't deploy anything.

What Mynt's hosting reports:

{{status}}

The app's latest log lines (secrets scrubbed):

{{logs}}

The build that is online: {{online}}

Mynt's verification of the previous fix, if it didn't pass:

{{checks}}

What to do:
- Find the cause from the status and the logs, then confirm it in the code.
- Fix it at the root, with a test that fails without the fix.
- Change nothing else.
- In `job/result.json`'s `notes`, write the diagnosis in a few plain sentences: what happened, why, and what the
  fix changes.

Mynt verifies the new build. A person puts it online; nothing here deploys it.
