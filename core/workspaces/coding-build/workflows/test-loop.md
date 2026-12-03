Write or extend the tests of {{app}} for this area: {{area}} (round {{round}} of {{max_rounds}}).

Mynt's `tests` check on the latest build ({{build}}):

{{tests}}

Other checks that failed on that build:

{{checks}}

What to do:
- Write tests that exercise {{area}}: the normal path, the edge cases and the failures a customer could hit.
- Use the test runner the app already has (`npm test` in `api/` and `web/`), and make `npm test` run the new tests.
- If a test shows a real bug in {{area}}, fix the code, not the test.
- Never skip, disable or loosen an existing test to make the run pass.
- In `job/result.json`'s `notes`, list the test files you added or changed.

Mynt runs the tests itself in its clean sandbox. The loop ends when Mynt's `tests` check passes.
