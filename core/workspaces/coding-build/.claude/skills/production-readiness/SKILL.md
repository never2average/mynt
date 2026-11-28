---
name: production-readiness
description: The production-readiness checklist every Mynt build must pass before pushing — the build's checking phase.
---

# Production readiness

Each item passes or fails. Mynt re-runs the checks it can (tests, secrets scan, dependency audit, SBOM, image
scan, disclosures) in a clean sandbox, so make them pass for real.

| Item | Passes when |
|---|---|
| `tests` | All tests pass, after `npm ci` from the committed `package-lock.json`. Mynt's checks and the images install no other way: without the lockfile, or with one out of step with a `package.json`, both fail. After adding or changing a dependency, run `npm install` and commit the lockfile. |
| `lint_typecheck` | The linter and type checker report no errors. |
| `secrets_scan` | There are no secrets in the tree or the git history. |
| `dependency_audit` | There are no high or critical advisories in production dependencies: `npm run audit` passes, with the lockfile committed. |
| `sbom` | A CycloneDX SBOM is generated and committed (e.g. `sbom.cdx.json`). |
| `image_scan` | Every image the Compose file starts builds from a clean checkout, from base images pinned by digest, and has no high or critical vulnerability that a newer base image or package would fix. |
| `disclosures` | Every required disclosure appears verbatim wherever its product does. |
| `permitted_actions` | Only the actions each product's build terms permit are used. |
| `no_financial_data` | The app collects no money, KYC or financial data. |
| `no_open_proxy` | Nothing forwards a caller's request to Mynt's API except `/v1/client/*`. Hosted on Mynt, the app key is added to every other call to Mynt on the way out, so a forwarding route would hand callers its powers. |
| `docs` | A README explains how to run, test and deploy. |

Record each result in `job/result.json` under `readiness`.
