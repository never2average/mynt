Fix what Mynt's verification of build {{build}} of {{app}} found that the app's own code can fix (round {{round}}
of {{max_rounds}}).

Failing checks, as Mynt recorded them:

{{checks}}

Findings of Mynt's independent audit (critical and high):

{{findings}}

What to do:
- Fix each failing check and finding above in the app's code, its Dockerfile or its dependencies.
- A vulnerable dependency: move to a fixed version. A base image with fixable vulnerabilities: a newer tag of the
  same image.
- Change nothing that isn't needed for these fixes.
- In `job/result.json`'s `notes`, list each check or finding with what you changed for it.

These are for Mynt or a person, not for you, so leave them alone:

{{not_app}}

Mynt verifies the new build in a clean sandbox. Only that verification says whether a check passes.
