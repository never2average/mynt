Make {{app}} meet its products' build terms in code (round {{round}} of {{max_rounds}}).

Mynt's checks of build {{build}} that a new build can fix:

{{checks}}

Each product's terms:

{{terms}}

What to do:
- Show every required disclosure verbatim, word for word, where the customer sees it before they commit, and
  record it with the SDK's `documentShown`. Don't rewrite, shorten or translate one.
- Use only the actions each product permits. Remove any screen or call that does something else.
- Don't use a banned phrase anywhere a customer can read it.
- In `job/result.json`'s `notes`, list where each disclosure is shown.

Mynt checks the new build itself. A person, a Mynt admin, signs the app off; neither you nor Mynt's checks do.
