Fix the security findings Mynt verified in {{app}} (round {{round}} of {{max_rounds}} of an infosec loop).

Mynt's staging code review of build {{build}} found these critical and high findings. Mynt found each quote in the
source at the file and line given, so each one is real:

{{findings}}

Mynt's verification of the previous fix, if it didn't pass:

{{checks}}

What to do:
- Fix every finding above at its root cause, in the file named and anywhere else the same pattern appears.
- Add or extend a test for each fix that fails without it.
- Change nothing else: no new features, no refactors beyond what a fix needs.
- In `job/result.json`'s `notes`, list each finding id with the file(s) you changed for it.

Mynt reviews the new build again itself. The loop ends when Mynt's review finds no critical or high finding, not
when you say it is fixed.
