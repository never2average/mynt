Fix what stops {{app}} going to Production that the app's own code can fix (round {{round}} of {{max_rounds}}).

Mynt's Production checks that a new build can fix:

{{checks}}

Failing checks of the latest build ({{build}}):

{{build_checks}}

Findings Mynt verified (critical and high):

{{findings}}

What to do:
- Fix each of these in the app's code, Dockerfile or dependencies.
- Change nothing else.
- In `job/result.json`'s `notes`, list each check with what you changed for it.

These need a person, not code, so leave them alone:

{{person}}

Mynt runs its Production checks again on the new build.
