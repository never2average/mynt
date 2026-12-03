Sweep {{app}} for secrets and for any way it could hold or forward Mynt's app key (round {{round}} of
{{max_rounds}}).

The rules:
- A hosted app never holds the Mynt app key. Mynt's hosting adds it to the app's requests on the way out; it is
  never in the app's code, its configuration, its environment files or its images.
- The app never forwards a caller's request to Mynt's server-side routes. Devices (web, mobile) run on client
  sessions only.
- No key-shaped value anywhere in the source: API keys, tokens, private keys, passwords, connection strings.

What Mynt's secrets scan found on the latest build ({{build}}):

{{secrets}}

What Mynt's staging code review verified about secrets and Mynt's server-side routes:

{{findings}}

What to do:
- Remove every key-shaped value from the source; read configuration from the environment by name instead.
- Remove any code path that reads, stores, logs or passes on the Mynt app key, or that proxies a caller's request
  to Mynt's server-side routes.
- Keep `.env*` files out of the repository (`.gitignore`), with a `.env.example` that has names and no values.
- In `job/result.json`'s `notes`, list each file you changed and why.

A secret found only in the repository's history can't be removed by a new build: a person rotates it. Mynt lists
those for them.

Mynt's secrets scan and its staging code review (the secrets and Mynt server-route items) confirm the sweep.
