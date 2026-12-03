Draft risk register entries for {{app}}. Don't change how the app works.

What the app is and does:

{{app_facts}}

Its products:

{{products}}

Mynt's risk models in force:

{{risk_models}}

Risks already on the app's register (don't repeat them):

{{existing}}

What to do:
- Read the app's code to see what it really does: its screens, its routes, what it stores, the services it calls.
- Draft between 3 and 12 risks that are specific to this app. Each is a draft: a person on the workspace reviews it
  and adds it to the register or drops it. Never add a risk to the register yourself.
- Write them in `job/result.json` as `risk_drafts`, a list of objects with exactly these fields: `title` (3 to 200
  characters), `category` (one of {{categories}}), `likelihood` (1 to 5), `impact` (1 to 5), `description` (what
  could go wrong, and where in the code), `mitigation` (what would reduce it).
- Also commit the same list as `docs/risk-drafts.json` on the build's branch.
