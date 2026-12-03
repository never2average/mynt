Fix what stops {{app}} moving to {{stage}} that the app's own code can fix (round {{round}} of {{max_rounds}}).

Mynt's checks that a new build can fix:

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

Moving the app, putting it online and signing it off are a person's actions; Mynt shows them at each step.
