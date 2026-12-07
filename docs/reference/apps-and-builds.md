# Apps and builds

This file covers what a builder does to make an app: create it, get access to products, have Mynt's coding agents build it, keep its code in a repository, host it and promote products with campaigns. It is for builders making apps.

See also: [Services](services.md), [Products](products.md), [Runtime API](runtime-api.md), [Workspaces and sign-in](workspaces-and-sign-in.md), [Solana programs](solana-programs.md), [Mynt Studio](studio.md).

## Apps

An app is a builder's experience around one or more financial products: a retirement planner, say. It belongs to a workspace, and everyone in that workspace can work on it.

| Tool | What it does |
| --- | --- |
| `create_app` | Creates a draft app in one of your workspaces, on the products it names. It declares what the app does (`actions`) and the disclosures it shows |
| `update_app` | Changes an app. Only the fields you pass change |
| `list_my_apps` | Lists the apps of every workspace you belong to, or of one, each with its stage |
| `preview_app` | Renders an app with full product details and flags products it can't show |
| `check_experience` | Says whether you have access to each product and whether the app meets each product's build terms |
| `publish_app` | Makes an app visible to everyone through `list_apps`. Only an app in Production can be published |
| `get_developer_dashboard` | Figures across your workspaces' apps for the last 7, 30 or 90 days. See [Attention](workspaces-and-sign-in.md#attention) |

An app has a stage: idea, staging or production. A new app starts as an idea, and only its workspace's owners and admins move it. See [Stages and promotion](workspaces-and-sign-in.md#stages-and-promotion).

A service is a different kind of thing built with the same machinery: an app record of kind `service`, with its own tools and checks (see [Services](services.md)). `list_my_apps` returns each record's `kind`. `update_app`, `preview_app`, `check_experience` and `publish_app` are for apps and refuse a service.

An app never holds funds or collects financial data itself. Onboarding, identity checks and payments hand off to the product's own flow (see [Hand-offs](runtime-api.md#hand-offs)).

## Building on a product

A product's builder decides who may build apps on it and what those apps may do.

### Access modes

Each product has an access mode, set with `set_product_access`.

| Mode | What other builders can do |
| --- | --- |
| `open` | Build and publish any app that meets the terms |
| `approval` (default) | Build now; go live once the product's builder approves their request |
| `private` | Build only when invited (`invite_developer`) |

Products in Mynt's reference catalogue have no owner and are always `open`.

### Build terms

Each product also has build terms:

- **Permitted actions:** `display`, `compare`, `prefill`, `deep_link`, `embed_widget`, `initiate_onboarding`
- **Required disclosures**
- **Banned phrases**
- **Allowed customer personas**
- **Branding**
- **Commercials:** none, referral fee or revenue share
- **`handoff_url`:** where runtime API hand-offs send the user (https)

### For the app's builder

- **Find products:** `list_buildable_products`, and `get_product_sdk` for the data shape, a sandbox sample, the permitted actions and the hand-offs.
- **Read the developer contract:** `get_developer_contract` returns exactly what an app can build against on a product's live version. See [The developer contract](products.md#the-developer-contract).
- **Ask for access:** `request_product_access` and `list_my_requests`.
- **Check and publish:** `check_experience`, then `publish_app`. Publishing needs access to every product and a passing check against each product's terms.

### For the product's builder

- **Inbox:** `list_requests` and `review_request` (approve or reject, with a note).
- **Visibility:** `list_experiences` shows every app that uses their products.
- **Control:** `revoke_access` withdraws an approval or invitation.
- **Kill switch:** `suspend_product_experiences` takes a product out of every app at once. The product goes private, every grant is revoked, and live campaigns using it are paused.

## Coding-agent builds

A builder can have Mynt build and ship one of their apps. `start_build` runs a coding agent in a fresh agent sandbox.

### How a build runs

- The sandbox only provides the machine. Mynt installs a pinned Claude Code there and runs it headless with a dollar budget (`--max-budget-usd`, from the build's cap).
- The agent reaches the model only through Mynt's agent proxy (`/agent`), using a token that works only while its build runs.
- Mynt calls Claude on Google Cloud Vertex AI with its own service account, or the Anthropic API with its own key. No credentials ever enter a sandbox.
- Builders follow the agent's activity live and can steer it: Mynt interrupts the current turn and sends their message as the next one.
- The agent writes the code against the app's products and their build terms. It uses a freshly generated SDK and a Mynt sandbox key (simulated hand-offs) for end-to-end tests.
- It reviews its own code for security issues and fixes them, starts a preview, and pushes a branch.

The agent's review is advice. Mynt verifies every build itself afterwards, in a sandbox the agent never touched (see [Verification](#verification)). When the server sets `BUILD_AUDIT=maxwell`, that verification also runs the [Maxwell](https://github.com/OnFinance/Maxwell) security audit, once, never in the agent's sandbox. The default is no audit.

### What the agent builds

The agent builds a whole app, not just a server: one Docker Compose project with

- `api/`, which holds the app key, mints client sessions and handles webhooks;
- `web/`;
- `mobile/`, Expo React Native by default, or Kotlin, Swift or Flutter on request.

It starts from `core/workspaces/coding-build/templates/mynt-app/` with the build's generated SDKs wired in.

The lead agent works with a team of subagents in `core/workspaces/coding-build/.claude/agents/`: an architect, server, web and mobile engineers, a read-only compliance reviewer, QA and release. Their skills are human-written skills found on GitHub by HyDE search (Mynt's own drafts used as the queries) and vendored with their upstream licence and source, plus a short Mynt layer.

### Agent sandbox providers

Builds, the product desk, governance review and the connector run in agent sandboxes from one of two providers.

| Provider | Used when |
| --- | --- |
| boat.dev | `BOAT_API_KEY` is set and `SANDBOX_PROVIDER` is not `freestyle` |
| Freestyle | `FREESTYLE_API_KEY` is set, and either `SANDBOX_PROVIDER=freestyle` or no `BOAT_API_KEY` is set |

The Freestyle adapter is `core/src/sandbox-providers/freestyle.ts`, behind the `SandboxHost` interface in `core/src/sandbox-host.ts`. On Freestyle:

- each sandbox is a VM with the agents' own `user` account and the sandbox env in a 0600 file;
- previews and source downloads are served at unguessable `style.dev` names, so the link is the credential, as with boat.dev's token-gated links;
- stopping a sandbox deletes the VM;
- machine spend counts toward the caps at `FREESTYLE_USD_PER_HOUR`.

### Working in the build's sandbox

The builder works in the same sandbox as the agents.

- `open_sandbox_editor` opens VS Code in the browser on the sandbox, through a private, token-gated link plus a password, with a terminal next to the agents. It works while a build runs, and after it ships for as long as its preview is up.
- `sandbox_run`, `sandbox_files` and `sandbox_diff` do the same from any MCP client.
- Output is capped and scrubbed of credentials, and everything the builder does is on the build's timeline.
- After a build ends, `reopen_sandbox` brings back a fresh sandbox on its pushed branch for a few hours, with the coding team's agent workspace and a short-lived GitHub token to push with. The same tools keep working.
- `close_sandbox` ends it.

### Live preview while the agents code

Once the agents' install has finished and the SDK is built, Mynt itself starts the app's dev servers with `core/workspaces/coding-build/scripts/dev_preview.sh`:

- Vite (`npm run dev` in `web/`) on 127.0.0.1:5173, with hot reload;
- the api (`npm run dev` in `api/`, the template's `tsx watch` from the app's own dev dependencies) on port 3000, on the build's sandbox key.

"Finished" means the package manager's own record is in `node_modules` and no install is running:

- the record is npm's `.package-lock.json`, pnpm's `.modules.yaml`, or yarn's `.yarn-integrity` or `.yarn-state.yml`;
- a running install is a process whose command line starts with `npm`, `pnpm` or `yarn` followed by `install`, `i`, `ci` or `add`.

The script never installs anything itself, so it never races the agents.

How the link works:

- Once Vite answers with any HTTP response, Mynt serves port 5173 at a private link, `live_preview_url` on `get_build`. It is shown while the agent runs (`coding` through `pushing`): the dev servers keep serving through the agent's own review, checks and push.
- On boat.dev the link forwards to the sandbox's 127.0.0.1 (`localhost: true`), as the editor's does.
- The link is a credential. It is never written to the timeline, and admins' listing leaves it out.
- While waiting for the install, Mynt retries every tick. Once the preview is up, while its dev server is up but not answering yet, or while the app has no `web/` yet, it retries every 6th tick. A retry also restarts a dev server that died, behind the same link.
- The script bounds its own waits by the clock: about 27 seconds at most, even when a server accepts connections but never answers. That is well under the 45 seconds Mynt gives it.
- The preview never fails a build.

When coding ends, Mynt stops both dev servers before it packages the source. Dependencies at any depth (`node_modules`) stay out of the package.

The template's `web/vite.config.ts` accepts the forwarder's host name, sends hot reload over port 443 and keeps Vite's cache outside the app, but only when the script starts it (`MYNT_LIVE_PREVIEW=1`). A builder's own `npm run dev` keeps Vite's localhost-only defaults.

After the build ships, `preview_url` is the verified Compose preview.

### Verification

The agent doesn't grade its own work. When it finishes, Mynt verifies the build itself, in a fresh sandbox the agent never touched, with no secrets.

1. **Package.** Mynt packages the source (without dependencies) and records its SHA-256. The verifier downloads it and checks the checksum.
2. **Mynt's own checks** (`core/src/verify-script.ts`):

   | Check | What Mynt runs | Fails when |
   |---|---|---|
   | `source` | the package's SHA-256 | it isn't the one Mynt recorded |
   | `tests` | `npm ci` from the committed `package-lock.json`, then `npm test` (or `pytest`) | a test fails, there are none, or a `package.json` has no lockfile (nothing is ever installed unlocked) |
   | `lint_typecheck` | the app's `lint` and `typecheck` scripts | either fails (a warning when the app has neither) |
   | `secrets_scan` | `gitleaks` over the files of the source | any secret is found |
   | `secrets_history` | `gitleaks` over the repository's history | never: a secret only in the history is a warning to rotate it |
   | `dependency_audit` | `npm audit --omit=dev --audit-level=high` on the source's lockfile (or `pip-audit`) | a production dependency has a high or critical advisory |
   | `static_scan` | `njsscan` and `bandit`, test files left out | a high-severity finding |
   | `sbom` | `syft`: a CycloneDX SBOM of the source, and one of every image built for `image_scan` | the source or an image has no SBOM with components |
   | `image_scan` | the app's images built with `docker build`, once, then `grype` over each image's SBOM | see [The image scan](#the-image-scan) |
   | `disclosures` | a search of the source for every disclosure the app's products require | one is missing |
   | `release` | on a Mynt that keeps images: each image stored by digest, the release manifest and its provenance signed, both checked by Mynt and by `cosign` | an image couldn't be stored, or a signature doesn't verify; see [Build once: the release](#build-once-the-release) |

   `gitleaks`, `syft`, `grype` and `cosign` are pinned by version and by the SHA-256 of their release archive (for `cosign`, of its release binary), both kept in `core/src/verify-script.ts`; a download that doesn't match is not used and its check fails. `njsscan` and `bandit` are pinned by version. To move a scanner, change its version and its two hashes (x86-64 and arm64) together.

   Every gate's rule is written down in Mynt's policy, [`core/schemas/build-verification-policy.json`](../../core/schemas/build-verification-policy.json): what blocks, at which severity, and each exception with its conditions and why it exists. The code enforces it, a test fails when the two disagree, and every pipeline record cites it by version and by the SHA-256 of its text.

   The dependency gate is Mynt's command, run whatever the app's own scripts and install flags say. An install's `--no-audit` only leaves npm's advisory printout out of that install. The starter has the same command as `npm run audit`, so a developer and CI can run the gate Mynt runs.
3. **Independent audit**, only with `BUILD_AUDIT=maxwell`. See [The independent audit](#the-independent-audit).
4. **Decision**, from Mynt's results only. The agent's own report is kept, as advice.
   - The build is `blocked` when the source changed during the audit, when an audit didn't finish or is incomplete, or on critical or high findings (the first few are named).
   - The build is `failed` on a failing check. Its `error` names each failed check with the start of what it found, such as `Not production-ready: secrets_scan (1 secret(s): …)`.
   - With a repository, the pushed branch must be exactly the verified source, or the build is `blocked`.
5. **Ship.** On success, Mynt exposes the token-gated preview and opens the pull request itself, through its GitHub App, with the verified results in the description. The agent never opens pull requests.

While Mynt verifies, the build's `phase_message` is the step it is on: the checks, the audit and its time limit. Once a build ends, `phase_message` is the reason it ended (as `error`), so whoever shows the phase shows why.

A build that didn't ship also has `next_step`: what to do about it. That is either to fix the named findings or checks and continue from the build, or to verify again. When the reason is Mynt's own (the audit ran out of time or budget, or Maxwell itself is broken), it names the setting a Mynt admin must change: `BUILD_AUDIT_MINUTES`, `BUILD_AUDIT_CAP_USD`, `BUILD_AUDIT_WORKFLOWS` or `BUILD_MAXWELL_COMMIT`.

### The image scan

An app that ships as containers has its images built and scanned by Mynt, in the verification sandbox (`core/src/verify-images.ts`).

- **Which images.** Every service of the root Compose file that Mynt's hosting starts: one that isn't behind a profile, built from its Dockerfile or pulled when it names an image. Without a Compose file, the root `Dockerfile`. A service behind a profile (the starter's `mobile`) is named as not scanned. An app with neither file ships no image, and the check passes saying so.
- **Built from the verified source.** The build context is a fresh extraction of the hash-checked package, the same files the app's own machine gets.
- **SBOM, then scan.** `syft` writes a CycloneDX SBOM of each built image, kept beside the source's. `grype` scans that SBOM, so the scan and the SBOM describe the same image.
- **What fails.** A high or critical vulnerability with a fixed version, in something the app's Dockerfile can put right: a system package (upgrade it), a package the image installs, or the runtime the image is built on (a newer base image). So does an image that doesn't build or has no SBOM.
- **What warns.** Each of these is listed by id in the check's detail:
  - a high or critical vulnerability with no fixed version yet;
  - one in a library compiled into a program that came with the base image (a Go or Rust executable its publisher built), which only a newer build of that image can fix;
  - a base image named by tag without a digest.
- **Why two kinds only warn.** The policy file says so in its own words (`image_scan.exceptions`: `no-fix-available` and `publisher-compiled`), with each one's conditions: it is listed by id on every build, and it fails the build from the first build after the build can fix it. Nothing a build can change removes either kind, so failing on them would stop every app on that base image without making one safer. The pipeline record carries the rule and both exceptions on the gate's row, so an auditor reads the exact bar, not a rounder one.
- **What is scanned is what runs.** On a Mynt that keeps images, the image that was scanned is exported, stored and signed, and those bytes are what hosting starts (see [Build once: the release](#build-once-the-release)). On a Mynt with no image store, hosting builds the images again on the app's own machine from the same verified commit: the images scanned are then builds of the same source and Dockerfiles, not the deployed bytes, and the record says so.
- **What it costs.** The image builds, the SBOMs and the scan run with the other checks, so their machine time counts toward the build's cap. No model is involved. The scanner downloads its vulnerability database on every build; it took 3.6 GB of the sandbox's disk when this was written (November 2026).
- **Without docker.** If the verification sandbox has no docker, nothing can be built. Mynt then scans the base images the Dockerfiles name, read from their registries, and the check is a warning at best: what each Dockerfile adds is covered only by `dependency_audit` and the source's SBOM.

The starter's Dockerfiles pin their base images by digest, install with `npm ci` only (a build without the committed `package-lock.json`, or with one out of step, fails: there is no unlocked install), apply Alpine's security updates in the shipped stage, install no other system package, and leave npm out of the image that runs the api. The starter commits its lockfile and an automated update configuration (`.github/dependabot.yml`: weekly pull requests for the npm dependencies and for each Dockerfile's base image, tag and digest together). An update reaches hosting only as a new build that passes every check. To move a base image by hand, change its tag and its digest together.

### Build once: the release

With an image store set up, Mynt ships exactly the images it verified: each is built once, stored by its digest, signed, and described by a signed provenance statement, and hosting runs those bytes. Nothing is built on an app's machine.

1. **Built before any of the app's code runs on the machine.** Right after the source is fetched (and after Mynt's Solana build, when there is one), the image stage runs on its own: `verify.sh --images`. The app's Dockerfiles run only inside build containers. Each image is listed (`syft`), scanned (`grype`) and exported (`docker save`, gzipped), and the Compose file's text is recorded. Mynt reads the result back at once and keeps its own copy; the `image_scan` row and every later record come from that copy, never from the file left in the sandbox, which the app's tests could rewrite.
2. **Stored under Mynt's own digest.** Mynt's server streams each archive out of the sandbox into the image store and hashes it on the way (`core/src/build-releases.ts`). The object's name is that SHA-256 (`images/sha256/<hex>.tar.gz`). An archive that doesn't hash to what the image stage reported is refused and the build fails. Each image's SBOM is stored with the build.
3. **Signed when the checks are in.** Mynt signs two documents with one Ed25519 key that exists only inside the [confidential host](confidential-computing.md) (`release-signer`; the service's `policy.json` lets Mynt's server ask it to sign and read its public half, nothing else):
   - **the manifest**, in `sha256sum`'s own format: each image archive, each SBOM, the Compose file and the source package. Its signature is the raw Ed25519 signature over the manifest's bytes;
   - **the provenance**: an in-toto Statement v1 with a SLSA provenance v1 predicate, in a DSSE envelope. Subjects: each archive and each image's own digest. Materials: the verified source package by its SHA-256, and each base image by the digest its Dockerfile pins (an unpinned base is listed without one, never guessed). It names the builder (this Mynt), the tools and their versions, the policy, and every check with its result.
4. **Checked twice.** Mynt's server verifies both signatures itself. Then `cosign` (pinned) checks them in the verification sandbox with the public key, as anyone outside Mynt would: `cosign verify-blob` for the manifest, `cosign verify-blob-attestation --type slsaprovenance1` for the provenance against each archive. Either failing fails the build's `release` check.
5. **Released only when the build is verified.** When the build ends `succeeded` (every check, and the audit when one is required), Mynt signs a SLSA verification summary for the release. Hosting requires it, so a build that was signed for the auditor to read and then blocked can never go online.

**The public key** is served at `/.well-known/mynt-release-key.pem` (and, with what it signs and where it lives, at `/.well-known/mynt-release-key.json`). `get_build_release` returns a build's images with their digests, sizes, scans and SBOMs and whether Mynt's signature verifies; with `documents: true` it also returns the manifest, its signature, both envelopes, the key and a ten-minute link to each SBOM. With those files:

```
cosign verify-blob --key mynt-release-key.pem --signature SHA256SUMS.sig --insecure-ignore-tlog=true SHA256SUMS
cosign verify-blob-attestation --key mynt-release-key.pem --signature provenance.dsse.json --type slsaprovenance1 --insecure-ignore-tlog=true <image archive>
```

**The SLSA level Mynt claims is Build L2**: the build runs on Mynt's hosted verification, not on anyone's workstation, and its provenance is generated and signed by Mynt's server, outside the build. It does not claim Build L3. What is missing, in the policy file's words:

- the images are exported by a Mynt script on the same sandbox machine and container engine as the build containers that run the app's Dockerfile. They are separated by container isolation and by order, which has not been independently assessed as the isolation L3 asks for;
- until the operator deploys the confidential service, the signing key is derived inside Mynt's own server process (the local confidential host), not in attested hardware;
- signatures are not recorded in a public transparency log (which is why the `cosign` commands turn that check off).

**The image store** is S3-compatible object storage (`core/src/image-store.ts` is the interface, `core/src/image-stores/object-storage.ts` the adapter). Mynt chose it over an OCI registry because it needs the least from an operator and keeps credentials off machines: a registry is one more service to run or rent, and a machine that pulls from it needs a registry login. A bucket needs one access key that stays on Mynt's server; a machine is handed a link to one archive that expires in twenty minutes (a presigned GET), with which it can read that object and do nothing else. What a registry would add (sharing layers between images, pulling only what changed) is paid for in bytes: each archive is whole.

| Setting | Default | What it is |
|---|---|---|
| `IMAGE_STORE_ENDPOINT` | Not set | The storage service's https address, without a path or the bucket's name |
| `IMAGE_STORE_BUCKET` | Not set | The bucket: private, used for nothing else |
| `IMAGE_STORE_REGION` | `us-east-1` | The region requests are signed for, as the provider names it |
| `IMAGE_MAX_MB` | 2048 | The largest one image archive may be (at most 5000); a larger image fails the image stage and says so |
| `IMAGE_KEEP_DAYS` | 14 | How long a verified build's images are kept when nothing runs them |

These are operational settings, and the store's access key is two keys in the key vault: `IMAGE_STORE_ACCESS_KEY_ID` and `IMAGE_STORE_SECRET_ACCESS_KEY` (see [Platform settings](platform-admin.md)). With the address, the bucket and both keys set, the next build is built once; until then Mynt keeps no images, hosting builds on each app's machine, and `ops_status` says which.

**Retention.** Every hour Mynt removes from the store what nothing can run any more. Kept, whatever their age: the images of every build that is online (or going online beside one), of the build that was online before it for each app (so `rollback_deploy` always has something to go back to), and of each app's newest verified build. Kept for `IMAGE_KEEP_DAYS`: every other verified build's. Removed at the next round: the images of a build that ended blocked or failed, and archives no build names. A build's record, signatures and provenance stay; `get_build_release` then says its images were removed, when and why, and putting it online is refused with what to do (start a new build with `continue_from` it).

**What it costs.** Per build: the export and its hashing (about as long as the images are large; a few hundred megabytes take tens of seconds), the transfer through Mynt's server into the store, and a `cosign` download of about 100 MB. The machine time counts toward the build's cap like the other checks; no model is involved. In the store: an app with an api and a web image is typically a few hundred megabytes per build, kept as above, so two to three builds per app at any time plus two weeks of recent ones.

**`continue_from`** starts a new build, which gets a release of its own. A build verified before Mynt kept images has none and can't go online on a Mynt that keeps them: continue from it.

### The independent audit

With `BUILD_AUDIT=maxwell`, a separate, audit-only Claude Code run (`core/workspaces/build-audit/`) executes the Maxwell workflows in `BUILD_AUDIT_WORKFLOWS` on its own copy of the source.

- **Its copy.** The copy is a fresh extraction of the hash-checked archive, made read-only, that Mynt's checks never touched. Mynt hashes every file of that copy before the audit and again after it, keeping the first hash itself. Git's own `.git` folders and `node_modules` aren't source and are left out. A file changed, added or deleted blocks the build and is named.
- **The pipeline's record.** An app Mynt builds has no pipeline files of its own: its pipeline is Mynt's verification, which an auditor reading only the source can't see. So before the audit starts, Mynt writes `job/pipeline-evidence.json` into the auditor's job folder (`core/src/pipeline-evidence.ts`), from its own files in the verification sandbox. It lists every check Mynt ran, with its tool and version, the command, the bar it holds a build to, its result and when it ran; every image Mynt built, with its base images, scan counts, each high or critical vulnerability by id, and the path of its SBOM; what the scan left out; and how the images reach production. Nothing in it comes from the coding agent, and it states results only: a warning is listed as a warning. The auditor's workspace tells it what the file is and to register the pipeline in Maxwell as the file records it. On a Mynt that keeps images the record also gives the release: each image's digest and the SHA-256 of its stored archive, the signed manifest and provenance (as files in the sandbox, with the public key), what Mynt's own check and `cosign` said of them, where the key lives, the SLSA level claimed with what the next one needs, and how the images reach an app's machine. And every gate's row carries the policy's rule for it, with each written exception. A production code review, which runs later in a sandbox of its own, gets the same record written from what Mynt kept when it verified the build (the checks, what produced each, the images and their scans, the signed release, each image's SBOM fetched from the image store and checked): it says the checks did not run again there, and gives a path only for a file that is really in that sandbox. A build verified before Mynt kept its results has no record, and the reviewer registers only what the checkout shows.
- **The tool.** Maxwell is fetched from `BUILD_MAXWELL_REPO` at the commit in `BUILD_MAXWELL_COMMIT`. The default is a commit pinned in `core/src/builds.ts`, the last one whose own checks pass; an empty value takes the default branch. Before any workflow runs, the audit's script (`scripts/audit.mjs` in the workspace) installs Maxwell and runs Maxwell's own checks. A commit that fails them blocks the build at once, before anything is spent on a workflow, and `next_step` tells a Mynt admin to pin a working commit.
- **How a workflow runs.** The auditor registers the application in Maxwell. The script then launches each workflow through Maxwell's own headless launcher, in the background, with Mynt's pinned Claude Code, the audit's model and what is left of its budget, and with Maxwell's folder marked trusted so Claude Code honours Maxwell's own permission rules. It watches each run. A run that makes no model call in the two minutes after its launch, or none for eleven minutes later on (longer than any one command a Maxwell agent may run), is ended as stuck. A run still going at the time limit is ended there, and the workflows after it aren't started.
- **The report.** The script rewrites the report from Maxwell's ledger every few seconds, so findings appear as Maxwell records them and an audit that is cut short still reports what it found. Each workflow that didn't finish is listed with why: `time`, `budget`, `tool`, `refused`, `stalled` or `failed`. The report is marked `complete` only when every configured workflow finished. It counts only when it exists, says `complete: true`, has counts, and lists every configured workflow under `workflows_run`. A missing or partial report never counts as a pass.
- **Time.** The audit has `BUILD_AUDIT_MINUTES` per attempt.
- **Budget.** It has `BUILD_AUDIT_CAP_USD` of model spend over all its attempts, on `BUILD_AUDIT_MODEL`, paid by Mynt. Maxwell's own runs spend from it too, through the same token. The token has its own meter key, which the proxy refuses once the budget is spent.
- **Machine time.** From the audit's start the sandboxes' machine time is the audit's too. The build's cap counts machine time only up to then, so an audit can't push a build over its cap.
- **Out of time or budget.** An audit out of time or budget is ended. The build is `blocked` saying which, what the audit had covered and any critical or high finding so far, and `next_step` names the setting a Mynt admin must change. It isn't run again: a second attempt would end the same way.
- **A refused review.** When the model provider's safeguards refuse the security review, in the auditor's own session or in one of Maxwell's runs, the build is `blocked` saying so, with the request id. It isn't run again, and no prompt is reworded to get past it. `next_step` gives a Mynt admin the choices: the provider's approval for security work, another model (`BUILD_AUDIT_MODEL`), or leaving the refused workflow out of `BUILD_AUDIT_WORKFLOWS`.
- **One more attempt.** An audit that ends without a complete report for another reason (the auditor ended its turn early, its run broke off, or a workflow's run failed or got stuck) runs once more, if the source is untouched and at least as much of the budget is left as the first attempt spent. Two such ends block the build.
- **Which workflows.** The default is `probe-cicd-env`, which examines how an application is built and released: pipeline definitions, Dockerfiles, package manifests, and the gates, image scans and SBOMs it can find evidence of. An app scaffolded from Mynt's starter has no pipeline files, so what it examines is the app's Dockerfiles and manifests and the pipeline record Mynt gives it; a build on a connected repository that carries pipeline files gets them examined too. Maxwell's secure code review, `execute-scr`, is not in the default, because it doesn't fit a per-build limit: it reviews each trust boundary and attack class with a separate agent, one after another, then refutes and verifies each candidate, and writes to its ledger only after that. Counted from its workflow script at the pinned commit with stand-in agents, an app with three boundaries and four attack classes each takes 31 agent runs with no finding and 67 with one candidate per unit, 16 to 52 of them before the first ledger write. Mynt has not measured a complete run of it in a build. To run it per build anyway, add it to `BUILD_AUDIT_WORKFLOWS` and raise `BUILD_AUDIT_MINUTES` and `BUILD_AUDIT_CAP_USD` to match. Mynt's own checks (static scan, secrets, dependency audit, SBOM, image scan) run on every build either way.

### The production code review

Before a build of an app or service goes to Production, Mynt reviews its code in full: one production code review of that exact build, complete, with no critical or high finding.

**Why it is its own step.** A build's own audit runs only the workflows that fit a per-build limit (see [The independent audit](#the-independent-audit)); by default that is `probe-cicd-env`, which for an app with no pipeline files examines almost nothing. Maxwell's secure code review, `execute-scr`, is a run of dozens of agents and doesn't fit that limit. So it runs once, before Production, on the build that will go live, with a time limit and a budget of its own.

**What is reviewed.** One verified build: the commit that build pushed, which Mynt checked was exactly the verified source when the build succeeded, and which is what hosting fetches when the build goes online. A review is never for "the app": a newer build needs its own.

**Who asks.**

| Tool | Who | What it does |
| --- | --- | --- |
| `request_production_review({ app_id, build_id? })` | An owner or admin of the app's workspace; a Mynt admin for any app | Asks for a review of one verified build (default: the latest build that passed Mynt's verification). Returns the review, `queued` |
| `get_production_review({ id })` | Every member of the app's workspace; Mynt admins | One review, with each finding, its coverage, and any exception recorded for its build |
| `list_production_reviews({ app_id?, status? })` | Every member (their workspaces' apps); Mynt admins (every workspace) | Reviews, newest first; the exceptions recorded; the limits in force; for one app, the builds a review can be asked for and what the workspace has used this month |
| `stop_production_review({ id })` | An owner or admin of the app's workspace; a Mynt admin | Ends a queued or running review. What it found and spent so far is kept. A stopped review doesn't pass |
| `waive_production_review({ app_id, build_id, reason })` | Mynt admins only | Records an exception for one build. See [An exception for one build](#an-exception-for-one-build) |

**Limits.** A review is Mynt's own spend, not the workspace's build budget, so it is bounded:

- one review runs per app at a time, and a build that already has a complete review isn't reviewed again;
- a workspace's own people start at most `PRODUCTION_REVIEW_WORKSPACE_MONTHLY` reviews per calendar month, and at most `PRODUCTION_REVIEW_WORKSPACE_MONTHLY_USD` of spend, counting each review in progress at its cap. A review stopped before it started doesn't count;
- a Mynt admin's start is not refused by the workspace's limits and doesn't use them up: that is how one more is granted;
- across Mynt, `PRODUCTION_REVIEW_CONCURRENCY` reviews (default 2) run at once; the rest wait as `queued`.

**How it runs.** Through the build audit's machinery, not a second one:

- a clean sandbox of its own, with no secrets. Mynt fetches the commit's archive with a short-lived token it writes to a file the script deletes before anything else runs; the token is never in a command or the sandbox's environment, and it is gone before the reviewer starts;
- the source unpacked read-only and hashed by Mynt before and after. A changed file fails the review and is named;
- the same reviewer, steered by `core/workspaces/build-audit/`: its script fetches Maxwell at the pinned commit (`BUILD_MAXWELL_COMMIT`), runs Maxwell's own checks, launches each workflow in `PRODUCTION_REVIEW_WORKFLOWS` through Maxwell's headless launcher, ends a run that goes quiet, and rewrites the report from Maxwell's ledger every few seconds;
- every model call goes through Mynt's proxy on `PRODUCTION_REVIEW_MODEL`, metered under the review's own key and refused once `PRODUCTION_REVIEW_CAP_USD` is spent;
- findings are kept as they are recorded, so `get_production_review` shows them while the review runs.

The reviewer never grades its work: Mynt reads the report and decides.

**The result.** Kept per review, for one app and one build:

| Status | Means |
| --- | --- |
| `queued`, `running` | Waiting for a reviewer, or in progress |
| `complete` | Every configured workflow finished, and the report says so |
| `incomplete` | It ran out of time or budget, its run stalled, or it ended without a complete report |
| `refused` | The model provider's safeguards refused the security review |
| `failed` | The review tool is broken at its pinned commit, the source couldn't be fetched, the read-only source changed, or the sandbox failed |
| `stopped` | Someone stopped it |

With it: findings by severity and each finding (title, file, workflow), in the build audit's report shape; coverage (the workflows that finished, and those that didn't, each with why); Mynt's measured cost (the model's spend and the sandbox's machine time) and time; the limits it ran with; and, when it isn't complete, the reason and a next step. A figure Mynt didn't measure is `null`, never 0: a review that never started has no cost, and one that wrote no report has no findings.

**A review that didn't finish never passes, and isn't run again by itself.** The reason says what happened and what it had covered; the next step says what to do. Out of time or budget: ask a Mynt admin to raise `PRODUCTION_REVIEW_MINUTES` or `PRODUCTION_REVIEW_CAP_USD`, then request it again. A refusal by the model provider is recorded with its request id, and no prompt is reworded to get past it: a Mynt admin gets the provider's approval for security work, changes `PRODUCTION_REVIEW_MODEL`, or records an exception.

#### An exception for one build

A provider-side refusal would otherwise block every promotion for good. So a Mynt admin can record an explicit exception with `waive_production_review({ app_id, build_id, reason })`:

- for one verified build only. The next build needs its own review or its own exception;
- with a reason of at least 20 characters;
- never by a Mynt admin who is a member of the app's workspace;
- never for findings: it is refused when the build's review recorded a critical or high finding, or already passed;
- recorded in the audit trail (`waive_production_review`, with the admin, the build, the reason and the review it stands in for);
- shown as it is, never as an ordinary pass: the promotion check reads "Waived by a Mynt admin: <reason> (<who>, <date>). No complete code review ran on build …", and the same is on the app's Security & risk tab and in `list_production_reviews`.

#### Production review settings

Operational settings: a Mynt admin changes them in the platform admin's [Operational settings](platform-admin.md#operational-settings), and a change applies to the next review asked for. A review keeps the limits it was asked with.

| Setting | Default | What it is |
| --- | --- | --- |
| `PRODUCTION_REVIEW_WORKFLOWS` | `execute-scr` | The review's workflows, in order |
| `PRODUCTION_REVIEW_MODEL` | `claude-sonnet-5-5` | The model it runs on |
| `PRODUCTION_REVIEW_MINUTES` | 180 | Time limit for one review (10 to 720) |
| `PRODUCTION_REVIEW_CAP_USD` | 60 | The most one review may spend on the model (1 to 1000) |
| `PRODUCTION_REVIEW_WORKSPACE_MONTHLY` | 4 | Reviews one workspace's owners and admins may start per calendar month |
| `PRODUCTION_REVIEW_WORKSPACE_MONTHLY_USD` | 200 | What one workspace's reviews may spend per calendar month |

`PRODUCTION_REVIEW_CONCURRENCY` (default 2) and `PRODUCTION_REVIEW_POLL_MS` (default 15000) are read from the server's environment only.

**What to expect.** `execute-scr` makes 31 agent runs for a small app with no finding and 67 with one candidate per unit, one after another (see [The independent audit](#the-independent-audit)). Maxwell's own recorded run on a two-app example took about 85 minutes and about US$98. The defaults (180 minutes, US$60) are a bound, not a measurement: what a review of one starter-sized app takes and costs on Mynt has not been measured yet, and a larger app may need a higher cap.

### The staging code review

A staging code review is a quick, cheap code review of one verified build while its app or service is an idea or in Staging. It exists so builders get findings early, before they ask for the [production code review](#the-production-code-review), which for a one-page app was measured at 2 h 38 min, US$60.30 and 151 agent runs.

**It never counts as the production code review.** Production always needs the full review, for every app and service: the `production_code_review` check, the production deploy gate and a service's takeover read production reviews only. A build that has only a staging review fails there with "has a staging code review; Production needs the full code review". No setting changes this.

An owner or admin of the app's workspace asks with `request_staging_review` (a Mynt admin for any app); every member reads it. `get_production_review`, `list_production_reviews` and `stop_production_review` cover both kinds, and each review says which it is (`kind`: `production` or `staging`). Once the app is in Production the tool refuses: there, a build needs the full review.

**How it runs.** One reviewer, in the same clean sandbox as a production review, on the same read-only copy of the commit the build pushed, hashed by Mynt before and after:

- the reviewer is steered by `core/workspaces/staging-review/`: its `CLAUDE.md`, a helper script, and a security-review checklist skill and a review method (its vulnerability categories and false-positive rules), both vendored from GitHub under the MIT licence with their licence text and source (`UPSTREAM.json`). It gets the [pipeline's record](#the-independent-audit) written from the build's stored results, as a production review does;
- it answers a fixed, written scope that Mynt owns, `core/schemas/staging-review-scope.json`, item by item: authentication and session handling; authorisation on every route; input validation and injection; secrets and key handling, including the rule that a hosted app never holds or forwards the Mynt app key; calls to Mynt's server-side routes; data exposure between users; dependency and supply-chain use; error handling and logging of sensitive data; the app's use of the product's required disclosures;
- its report must match `core/schemas/staging-review-report.schema.json`: every scope item as `reviewed` (with the files read and notes), `not_applicable` (with why) or `not_reviewed` (with why), the files examined, and each finding with its severity, file, line and a quote copied from the source.

**Mynt checks the report itself.** The reviewer never grades its work, and the report has no field in which to call itself complete. Once the reviewer has been ended and the source has hashed the same, Mynt reads four things:

| Mynt checks | How |
| --- | --- |
| The report's shape | Validated against the report schema |
| The scope | Every item is answered. `reviewed` must name a file Mynt saw the reviewer open. `not_applicable` needs a reason and is refused for an item that applies to every application. `not_reviewed` is incomplete |
| The evidence | Each finding's quote must be in the file it names, white space aside. A quote found away from the line given is kept at the line where it really is. A finding whose quote isn't there is dropped and listed (`staging.dropped_findings`), and never counts. More than two dropped findings make the review incomplete |
| Coverage | The share of the app's source lines the reviewer opened. Mynt lists the source files itself (lockfiles, generated output and installed packages are not source) and counts the reviewer's successful `Read` calls from its tool-call log, as Mynt's runner recorded it. What the report says it examined is not counted, nor is a shell `cat` or a search |

**Complete** means all four hold, with coverage at or above `STAGING_REVIEW_MIN_COVERAGE`. Anything else is `incomplete`, with each reason in words. Out of time, out of budget and a model refusal are said as for a production review, and a staging review is never run again by itself. The record kept is Mynt's verdict (its verified findings, its coverage figures), not the reviewer's report.

**What it gates.** Nothing by itself:

- the move to Staging lists it as `staging_code_review`, advisory: a warning when the build has no staging review, when one is running, when it didn't finish, or when it found something. It never blocks the move;
- its critical and high findings, each verified by Mynt in the source, are that build's open findings. They fail `audit_findings` on the move to Production and at the production deploy gate, until a new build fixes them. A clean production review of the same build does not clear them.

**What it will miss.** It is one pass by one reviewer over a fixed list, with one verification pass over its own candidates. The production review reads the code per trust boundary and attack class with a separate reviewer for each, has every candidate finding refuted by two or three independent agents and verified by another, and audits the pipeline and the developer environment. So a staging review is weaker on flaws that need several files read together, on anything outside its nine items, and on a mistaken finding surviving (Mynt checks that the quoted code exists, not that it is exploitable).

#### Staging review settings

Operational settings, changed by admins and read when a review is asked for; a review keeps the limits it was asked with.

| Setting | Default | What it sets |
| --- | --- | --- |
| `STAGING_REVIEW_MODEL` | `claude-sonnet-5-5` | The model it runs on |
| `STAGING_REVIEW_MINUTES` | 60 | Time limit for one staging review (10 to 240) |
| `STAGING_REVIEW_CAP_USD` | 15 | The most one staging review may spend on the model (1 to 200) |
| `STAGING_REVIEW_MIN_COVERAGE` | 0.9 | The share of the source lines the reviewer must have opened, by Mynt's count (0.5 to 1) |
| `STAGING_REVIEW_WORKSPACE_MONTHLY` | 20 | Staging reviews one workspace's owners and admins may start per calendar month, counted apart from production reviews |

Staging reviews share the production review's worker and `PRODUCTION_REVIEW_CONCURRENCY`; one review of either kind runs per app at a time.

### Tracking a build

| Tool | Shows |
| --- | --- |
| `get_build` | Phase, timeline, cost against the cap, Maxwell summary, readiness and links; and, when Mynt kept its images, its `release` |
| `get_build_release` | The build's [release](#build-once-the-release): each image's digest, the SHA-256 and size of its stored archive, whether Mynt's signature verifies, its scan and SBOM; with `documents: true`, the signed files themselves |
| `get_build_activity` | The agent's activity |
| `steer_build` | Sends the agent a message |
| `stop_build` | Stops the build |
| `list_builds` | This month's spend, optionally for one app (`app_id`), and `budget` |
| `list_all_builds` | Mynt admins: every build and total spend |

`budget` says what a new build's cap may be:

| Field | Meaning |
| --- | --- |
| `default_cap_usd` | The default cap |
| `month_left_usd` | What is left of the builder's month |
| `workspace_left_usd` | What is left of the workspace's budget, with `app_id`, for an app in a workspace with its own budget; otherwise null |
| `min_cap_usd` | Below this much left, no build starts |
| `session_cap_above_usd` | A session build's cap must be above this |

Mynt Studio's cap pickers start from it. `start_build` still checks every limit.

### Cost and time

`get_build` and every build in `list_builds` also report what the build cost and how long it took, as measured. The older fields (`cost_usd`, `cap_usd`, `created_at`, `finished_at`) are unchanged.

A figure Mynt didn't measure is `null`, never 0, with its reason in `not_measured`, keyed by the field's path, such as `"durations_seconds.coding"`.

| Field | What it is | Measured from |
| --- | --- | --- |
| `cost_cents` | Spend against the cap so far | `cost_usd`, which Mynt reads on every tick while the agent works and Mynt verifies. A build that never got a sandbox spent nothing (0). A build whose sandbox was up but whose cost was never read (one that ended while provisioning) is `null` |
| `cap_cents` | The build's cap | `cap_usd` |
| `cost_parts_cents.coding_agents` | The coding agents' model spend | The larger of what the runner reports and what Mynt's agent proxy metered for the build, recorded with each cost reading (`agent_cost_usd`) |
| `cost_parts_cents.sandboxes` | Machine time of the build sandbox and the verification sandbox, up to the start of Mynt's audit when one runs | The sandbox provider's own dollars (`sandbox_cost_usd`). Time a sandbox stays up after the build ends (its preview, a reopened sandbox) is metered as hosting usage, not here |
| `audit_cost_cents` | Mynt's agent audit, paid by Mynt, outside the cap and not in `cost_cents` | Its model spend over all its attempts (the larger of the auditors' own reports and the proxy's meter) plus the sandboxes' machine time while it ran (`audit_cost_usd`); `null` when no agent audit ran |
| `timing` | `queued_at`, `started_at` (Mynt asked for the sandbox), `coding_started_at`, `verify_started_at`, `finished_at` | The build's own timestamps and its timeline's first `provisioning`, `coding` and `verifying` entries |
| `durations_seconds` | `queued` (to `started_at`), `coding` (to `verify_started_at`, or the end), `verify` (to the end), `total` | `timing`; a running build's count up to `measured_at` |

Builds measured before the parts were kept keep their total; their parts are `null`. The columns `agent_cost_usd`, `sandbox_cost_usd` and `audit_cost_usd` are nullable and filled going forward.

### Activity

As a build runs, Mynt reads the agent's output from the sandbox on every tick and stores it, summarised, in `build_activity`: the agent's messages, the commands it runs and the files it edits, each with a `seq` and a time.

- The history stays after the sandbox stops. Each build keeps its latest 5,000 entries.
- `get_build_activity` without `after` returns the latest entries, newest first.
- To follow a build, pass the `cursor` from the last call as `after`. The result holds only newer entries, oldest first, and a new `cursor`, which stays the same while nothing new has arrived.
- `first_seq` is the oldest entry still kept. A follower whose cursor is below it has missed entries trimmed by the limit.
- Summaries are scrubbed of credentials (as `sandbox_run` output is) before they're cut to length, and control characters are dropped.

Activity is the agent's own account. It is shown to the builder and never used to decide anything.

### Following the agent's words

The agent runs with `--include-partial-messages`, so Mynt also sees a message while it is being written. Pass `text_deltas: true` to `get_build_activity` to get those words too.

- They arrive as `text_delta` entries. Each holds the next piece of one text block, oldest first, and carries a `stream`: the model's message id and the block's index.
- When the block is whole, its `message` entry follows with the same `stream`. A follower that showed the pieces closes that part and doesn't print the message again. A `message` without a `stream` wasn't streamed, and is shown on its own.
- Without `text_deltas` (the default), `text_delta` entries are left out, and `stream` is an extra field older callers can ignore.

How fresh it is:

- A follower (a call with `after`, or with `text_deltas`) gets the agent's log read there and then when the last read is over a second old. Polling about every 700 ms shows the agent's words within a second or two of their being written.
- Reads stay at most one a second per build, however often it's asked.

How pieces are scrubbed:

- Never one by one. Each block's text is accumulated and scrubbed whole, and only its settled part (up to its last space or line break) goes out. A token split across two pieces, or still being written, is held back until it's complete and can be recognised.
- If scrubbing more of the text would change what was already sent (a private key block, recognised once its content follows its BEGIN line), the block stops streaming and only its `message` is added.
- A block streams up to 16,000 characters. Past that, only its `message` is added.

### Following the agent's reasoning

Mynt also keeps the agent's thinking, as far as the model returns it to Claude Code. A thinking block with no text adds nothing, and signatures are never kept.

- Pass `reasoning: true` to `get_build_activity` to get a `thinking` entry for each whole thinking block.
- With `text_deltas: true` as well, `thinking_delta` entries arrive while it's written, tied to their `thinking` entry by `stream` exactly as `text_delta` entries are tied to their `message`.
- Thinking is scrubbed of secrets exactly as messages are.
- Without `reasoning` (the default) neither kind is returned, so existing callers (the sample chat, the SDKs) see what they always did.

Mynt Studio's chat asks for it and shows it as a collapsible Reasoning block above the agent's words.

The runner passes Claude Code a settings file with `showThinkingSummaries: true`, Claude Code's documented setting for thinking summaries in place of redacted blocks. Its documentation describes the setting for interactive sessions and says nothing about `-p` runs. Whether a given model's thinking arrives with text in a headless run hasn't been confirmed on a live build.

### App workspaces

Each app (a Service too) has one long-running coding workspace, and Mynt Studio's builder chat is a continuing conversation with the coding agent in it (`core/src/app-workspaces.ts`). Builds as above still exist, and old builds stay as history; a workspace ships through the same verification.

**What the workspace holds.** One sandbox machine per app, holding the app's working tree in `~/workspace/app`, its installed dependencies, its dev servers (the live preview, `scripts/dev_preview.sh`) and the coding agent's own Claude Code session. It has no fixed lifetime: Mynt pauses and deletes it itself.

**A conversation, one turn per message.** `send_workspace_message` is the developer's next message.

- Each message is a turn: Mynt runs Claude Code once in the machine, continuing the conversation's session with `claude --resume`, so the agent has everything said before. The first turn of a conversation starts a new session.
- A message sent while the agent is mid-turn in that conversation steers it: the runner interrupts the turn and sends it as the next message. One that arrives as the turn is ending (the agent has stopped reading) becomes the next turn, never lost.
- `stop_workspace_turn` (Stop) interrupts the turn under way. Its work so far stays in the workspace and is saved; queued messages are dropped.
- `new_workspace_conversation` (/clear) starts a new conversation on the same machine and tree, the agent's context fresh. `resume_workspace_conversation` (/resume) reopens an earlier one; its session is put back onto the machine at its next turn if the machine doesn't have it. `list_workspace_conversations` lists them.
- How the agent works in a workspace is its workspace folder's: `core/workspaces/coding-build/CLAUDE.md`, "Workspace mode". `job/build.json` says `mode: "workspace"`, fresh each turn.

**Saved outside the machine, after every turn.** So a machine can go at any time without losing anything:

- the working tree: uncommitted work as a WIP commit (`refs/mynt/wip`, the index left at HEAD), every ref in a git bundle kept in Mynt (up to 32 MB; a bigger tree is kept only on its pushed branch), and HEAD pushed to the workspace's own branch in the app's repository, `mynt/workspace-<app id prefix>` (Mynt's branch: it follows the tree, rewritten if the agent rewrote its history; never the default branch);
- per conversation, the agent's session: Claude Code's transcript (`~/.claude/projects/<cwd>/<session>.jsonl`), scrubbed of secrets value by value (every line stays valid JSON, so it still resumes; thinking signatures are left as they are) and gzipped, up to 16 MB; and its todo lists (`~/.claude/todos/`);
- the turn log (`workspace_turns`) and the conversation's activity, the developer's messages included.

A tree with a file holding a key Mynt gave the machine (its sandbox key, its push token) isn't saved: the last save stands, and the workspace's timeline says which file.

**Warm, paused, saved.**

| State | Shown as | What it means |
| --- | --- | --- |
| `warm` | Warm, or Rebuilt from saved state | The machine is running. |
| `paused` | Paused | Idle for `WORKSPACE_IDLE_PAUSE_MINUTES` (default 10): saved, then paused. Memory and disk are kept and only storage is billed; the next message resumes it as it was. A visit to the preview wakes it on Freestyle. |
| `saved` | Saved | Paused for `WORKSPACE_IDLE_DELETE_HOURS` (default 24), or its machine is gone (expired, evicted): no machine; everything is in Mynt. |
| `provisioning`, `restoring`, `resuming` | Starting, or Restoring | A machine is being made or resumed. |

A message to a `saved` workspace rebuilds it: a new machine, the tree from the saved bundle (else the workspace's branch, else the app's repository), dependencies reinstalled in the background (`npm ci`), and the conversation's session restored before the agent resumes. A machine found gone while warm is noticed within a minute; a turn running on it fails ("its work since the last save is lost"), and queued messages carry on on a new machine. On a host that can't pause machines (boat.dev), idle saves the workspace and deletes its machine instead.

The machine is created without a time limit; the host's own backstops (Freestyle's `maxRunSeconds`, 12 hours in one run, and `autoDeleteSeconds`, a day past Mynt's delete) catch a machine Mynt doesn't get to. Freestyle's `ttlSeconds` isn't used: it counts paused time too.

**Ship.** `ship_workspace` (Ship, /ship) waits for the turn under way, then runs the agent's ship turn in the conversation (steps 2 to 4 and 6 of CLAUDE.md: self-review, readiness, preview, `job/result.json`; it commits but doesn't push). Mynt then commits anything left, pushes the tree to a build branch (`mynt/build-<id prefix>`) and verifies it in a clean sandbox exactly as any build (`BuildService.shipFromWorkspace`). The build's sandbox is the workspace's: the build never stops it, and its machine time and model spend are the workspace's own, metered there. While the build is verified the workspace stays as it is (messages wait, it isn't paused); afterwards the conversation carries on.

**Costs and caps.** A turn spends the sender's monthly build budget (`BUILD_MONTHLY_CAP_USD`, and the workspace's `BUILD_WORKSPACE_MONTHLY_CAP_USD`) as builds do, with a cap of `BUILD_CAP_USD` each (a running turn reserves it), and is stopped once its model spend plus its machine time pass it. The machine's time is metered from its host about once a minute at `FREESTYLE_USD_PER_HOUR`, charged to whoever sent the last message: on Freestyle only the time it ran (its `totalRunSeconds`; elsewhere, and where the host gives no count, the time since it was made). A paused machine's storage, a fraction of a cent an hour, isn't metered. A workspace whose developer's month is used up is paused. `get_app_workspace` says what the app's workspaces spent this month.

| Tool | Does |
| --- | --- |
| `get_app_workspace` | The state and its label, the preview, the conversation and turn, a ship under way, what was last saved, when it pauses and is deleted |
| `send_workspace_message` | The next turn, or a steer |
| `get_workspace_activity` | A conversation's activity, with a cursor to follow it |
| `stop_workspace_turn` | Stop |
| `list_workspace_conversations`, `new_workspace_conversation`, `resume_workspace_conversation` | /resume and /clear |
| `ship_workspace` | Ship |
| `pause_app_workspace` | Save and pause now |

### Session builds

`start_build` with `mode: "session"` works like a chat with the coding agent.

- The agent does the first request (`goal`), reports `coding` "Waiting for your next message", and stays open, keeping its context.
- Each `steer_build` message is the next request. Sent while a request is still running, it interrupts that request and becomes the next one.
- `finish_build` ends the session. Once its current request is done, the agent reviews, checks, previews and pushes the work, then exits. Mynt then verifies the build in a clean sandbox exactly as any other.
- Finishing never interrupts the current request. Once a session is finishing it takes no more steers. A message that slips in as it starts finishing isn't delivered, and the build's timeline says so.
- `steer_build`'s `steered: true` means Mynt queued the message, not that the agent read it.
- The sandbox is billed while it waits, so idle time counts against the build's cap.

Mynt also finishes a session itself, so that neither idleness, the time limit nor the cap ends it with the work unshipped:

- after it has been idle (nothing running, nothing waiting) for `BUILD_SESSION_IDLE_MS`, which defaults to 15 minutes and can be from 1 minute to 24 hours;
- 30 minutes before its sandbox's time limit (`BUILD_SANDBOX_TTL_SECONDS`, default 4 hours, counted from when Mynt asked for the sandbox);
- once it has spent 70% of its cap, or earlier on a small cap, so that at least US$2 is left for the finish turn.

That US$2 is an estimate of one finish turn, not a measured figure. A session build therefore needs a cap above US$2, and `start_build` refuses a smaller one.

A finish is recorded first and then put in the agent's inbox. If the sandbox can't be reached at that moment, the finish still stands and Mynt delivers it on its next ticks.

Mynt runs the agent's runner with `MYNT_AGENT_HOLD=1` and `MYNT_AGENT_IDLE_MS`, and writes its inbox items whole (a temporary name, then a rename).

### Continuing a build

`start_build` with `continue_from: <build_id>` starts from an earlier finished build of yours.

- **A build that shipped** continues from the branch it pushed, on the same app and repository. Mynt must have confirmed that push: the build has a verified commit, or Mynt opened its pull request. The new build starts at the verified commit.
- **A build that Mynt blocked or failed** has no verified branch, and without a repository it pushed nothing at all. When verification ends a build that way, Mynt reads back the source package it verified, checks it against the SHA-256 it recorded, and keeps it for 7 days (`core/src/build-sources.ts`; packages over 24 MB aren't kept). The build's timeline says until when. The new build starts with that package unpacked in its sandbox, with its local git history, and its agents are told what stopped the earlier build. It needs no repository; with one, it pushes its own branch there.
- A build that kept no source and has no verified branch is refused, saying so: start a new build without `continue_from`.

Use it after a session ends, to change a shipped app, or to fix what the checks or the audit found without building the app again from nothing.

### App kinds

A new app can start from a working base for its kind instead of a blank prompt. `list_app_kinds` lists the kinds, and `start_build` takes one as `kind`.

Each kind is a JSON file in the coding agent's workspace folder, `core/workspaces/coding-build/templates/kinds/<kind>.json`, checked against `core/schemas/app-kind.schema.json`. It holds:

- a title and a one-line description;
- the product lines it builds on;
- a goal to start from and edit;
- the screens and flows to build first;
- the SDK calls it relies on.

Mynt refuses a kind that isn't there, stores the kind with the build (`kind` on `get_build`) and puts it in the agent's build spec.

The agent reads that file and scaffolds with `scripts/scaffold_app.py --kind <kind>`. This lays the kind's screens over the starter app as placeholders that compile: `web/src/screens/` with a shell that switches between them, and `mobile/app/<screen>.tsx` for Expo. The kind's journey screen is the starter's journey runner. A copy of the kind is kept as `mynt-kind.json`.

The kinds follow the products published for US builders to build on: deposit accounts (a certificate of deposit, a money market account), retirement accounts (an IRA, a 401(k) plan), a money market fund, and Treasury Inflation-Protected Securities. A kind may also name the product categories in its lines it is for (`categories`), so a retirement kind doesn't pick a money market fund.

| Kind | Product lines | Categories |
| --- | --- | --- |
| `savings-goals` (Savings goals) | `account_operations` | `deposits` |
| `certificates-of-deposit` (Certificates of deposit) | `account_operations` | `deposits` |
| `cash-reserve` (Cash reserve) | `account_operations`, `wealth` | `deposits`, `mutual_funds` |
| `retirement-account` (Retirement account) | `wealth` | `retirement` |
| `treasury-securities` (Treasury securities) | `credit` | `bonds` |

Continuous integration scaffolds every kind and compiles its api, web and mobile.

### App ideas

Specific apps someone could build on a kind are rows in Postgres (`financial_products.app_ideas`), not part of the kind's file. Each has:

- an id (a slug, unique across every idea) and the kind it builds on;
- a chip label (`chip_label`): what the Build page's chip says, 1 to 34 characters on one line, plain words saying what the app is, such as "Two-key household fund";
- a problem statement: who has the problem and what it is, in plain words, such as "Roommates chase each other for their share of rent and bills". At most 80 characters, one line, shown as the chip's tooltip;
- a pitch: what the app does about it, in one line of at most 120 characters;
- a goal to start the build from and edit (40 to 1200 characters);
- the product lines it builds on: some or all of the kind's (a line is allowed only when some kind declares it);
- optionally, the product categories in those lines it is for (`categories`, within the kind's own), and words from the names of the products it is for (`product_names`, such as "Money Market Account") when a category is still too wide;
- a status (`active` or `retired`) and a sort order within its kind.

Builders read the active ones with `list_app_ideas`, optionally for one `kind`.

Mynt admins keep them:

- `create_app_idea` adds one.
- `update_app_idea` changes some fields; the fields left out stay, and `status: "active"` brings back a retired one.
- `retire_app_idea` retires one.
- `list_app_ideas` with `include_retired` shows retired ones.

Each change is audited.

### What Mynt refuses in an app idea

Mynt checks every idea it stores. It refuses:

- an idea whose kind isn't there or whose lines aren't the kind's;
- text about what no kind builds on: lending, insurance, investing, trading or cards;
- text that frames the people an app serves as sellers of goods;
- promises, projections and advice: earnings, yields, returns, a percentage, guarantees, "risk-free", beating or outpacing inflation, recommendations and advice ("the app shows information, not advice" is the one way the word may appear);
- a web address;
- an SDK call the kind doesn't rely on;
- for a stablecoin-settled kind, a goal that doesn't say it shows dollars only, never crypto.

Factual words about the products, such as interest, rate, matures, retirement and fund, are fine.

### The app ideas Mynt ships

The ideas Mynt ships come in two sets, each checked against `core/schemas/app-idea-seed.schema.json`:

- v1: `core/workspaces/coding-build/templates/ideas.seed.json`, the first sixteen.
- v2: `ideas.v2.seed.json`, sixteen sharper ideas on the same live products with new ids, each with its own angle and core loop. Examples are a two-key household emergency fund, a wedding CD ladder with one rung per payment, a found-money sweep, a 401(k) step inside a new job's onboarding checklist and a TIPS tuition calendar.

Mynt never adds either by itself, on startup or on deploy. A Mynt admin adds one with `seed_app_ideas` (`seed: "v1"`, the default, or `"v2"`), or from `core/` with:

```sh
node scripts/seed-app-ideas.mjs --url <mynt MCP URL> --login [--seed v2] [--replace] [--products]
```

- It adds the ideas that aren't there yet. It never overwrites an idea already there, edited or retired, so it is safe to run again.
- With `replace: true` it then retires every active idea that isn't in the set (v1's and any an admin added), returns their ids as `retired`, and audits them. It never deletes a row, and `update_app_idea` with `status: "active"` brings one back.
- To move a Mynt server from v1 to v2, call `seed_app_ideas` with the arguments below.

```json
{ "seed": "v2", "replace": true }
```

### Chip labels on older ideas

Chip labels came after the first ideas were stored, so a row added before them has `chip_label: null`. `list_app_ideas` returns it as null, and Studio cuts the problem to 34 characters instead. Every shipped idea has one.

`seed_app_ideas` with `labels_only: true` (and the set's `seed`) adds and retires nothing. For each of the set's ideas already in the database it:

- fills in the set's chip label on one that has none (`filled`);
- leaves one that has a label, an admin's or the seed's, as it is (`kept`);
- lists the set's ids that aren't in the database (`missing`).

It is audited like any seed. `seed_product_ideas` takes `labels_only: true` the same way. The seed script does both with `--labels-only` (`--seed v2 --labels-only --products`).

On the server, the same functions are `fillAppIdeaChipLabels(db, seedIdeas(APP_IDEAS_V2_SEED_PATH))` (`core/src/app-ideas.ts`) and `fillProductIdeaChipLabels(db)` (`core/src/product-ideas.ts`).

Because `update_app_idea` and `update_product_idea` check the idea whole, an idea without a chip label needs one before any other field of it can change.

### Kinds and ideas on the Build page

In its App mode, the Build page in Mynt Studio shows up to six app ideas as chips, picked once per page load with at least one per kind when it can.

- Each chip shows its chip label on one line, never wrapping, with the problem as its tooltip.
- The Templates tab shows every idea as a row: the problem, what the app does, the kind, its product lines and a Use button.
- Using an idea fills the prompt with its goal. It picks every published product in the idea's lines that is in its categories and, when the idea names some, whose name contains one of its product names. The composer's Products button then names the one product, or says how many.
- A chip is shown only for an idea that has a published product to pick. One with none stays on the Templates tab, marked "No product yet", with Create product.
- A kind with no ideas is offered as an idea itself: its title, description and goal. So a Mynt server with no ideas yet offers the kinds themselves, as chips and as Templates rows. Using a kind fills the prompt with its goal and picks the published products in its lines and categories.

Financial product mode shows product ideas instead (see [Product ideas](products.md#product-ideas)).

### Spend

| Setting | Caps | Default |
| --- | --- | --- |
| `BUILD_CAP_USD` | One build | 10 |
| `BUILD_MONTHLY_CAP_USD` | One builder per month | 100 |
| `BUILD_WORKSPACE_MONTHLY_CAP_USD` | One workspace per month, shared by everyone building its apps | Unset: no workspace budget |

A build must fit both the builder's and the workspace's budget. Mynt reads the sandbox's machine and model cost as it runs, and stops a build that passes its cap.

### Build settings

Builds are disabled unless the server has all three of these:

- a sandbox provider key: `BOAT_API_KEY` or `FREESTYLE_API_KEY` (see [Agent sandbox providers](#agent-sandbox-providers));
- `PUBLIC_URL`;
- a model backend for the agent proxy, one of:
  - `GOOGLE_APPLICATION_CREDENTIALS`: a service account key file with Vertex AI User on a project where the Claude models are enabled, with optional `VERTEX_PROJECT_ID` and `VERTEX_REGION` (default `global`);
  - `ANTHROPIC_API_KEY`: a dedicated key with a spend limit.

Pushing to repositories is disabled without `GITHUB_APP_ID`, `GITHUB_APP_PRIVATE_KEY` and `GITHUB_APP_SLUG`.

| Optional setting | Default |
| --- | --- |
| `BUILD_AGENT_MODEL` | `claude-opus-5-5` |
| `BUILD_SANDBOX_TYPE` | `default` |
| `BUILD_SANDBOX_TTL_SECONDS` | 4 hours |
| `BUILD_SESSION_IDLE_MS` | 15 minutes |
| `BUILD_AUDIT` | `none`; `maxwell` turns the independent audit on |
| `BUILD_AUDIT_MODEL` | `claude-sonnet-5-5` |
| `BUILD_AUDIT_CAP_USD` | 5 |
| `BUILD_AUDIT_MINUTES` | 20 |
| `BUILD_AUDIT_WORKFLOWS` | `probe-cicd-env` |
| `BUILD_MAXWELL_COMMIT` | The Maxwell commit pinned in `core/src/builds.ts` |
| `FREESTYLE_USD_PER_HOUR` | 0.2 |
| `WORKSPACE_IDLE_PAUSE_MINUTES` | 10 |
| `WORKSPACE_IDLE_DELETE_HOURS` | 24 |

## Repositories

Builders install the Mynt GitHub App on a repository and run `connect_repository`. Each build gets an installation token limited to that one repository, with contents and pull-request write access for an hour. No long-lived credential enters the sandbox.

A builder needs no repository of their own: see [Managed repositories](#managed-repositories).

### Who may connect a repository

The App being installed on a repository only says Mynt can reach it, not that the person asking may use it. So a connection is approved only when the person can push to it, checked with GitHub, or when a Mynt admin approves it (`core/src/repo-ownership.ts`, `core/src/repo-approvals.ts`).

### The check with GitHub

On `connect_repository`:

1. Mynt takes the GitHub account linked to the builder's sign-in, verified, as the identity provider reports it to Mynt's server (`get_linked_accounts`). It never uses anything the client sends, and has no GitHub sign-in of its own.
2. It finds that account's current login from its stable GitHub id.
3. It asks GitHub, through the App installation covering the repository, for that login's permission there (`GET /repos/{owner}/{repo}/collaborators/{login}/permission`).
4. `admin`, `maintain` or `write` approves the connection at once (audited as `auto_approve_repository_connection`) and records the repository's stable id.

The repository is pinned by id. It is read before and after the permission check. It isn't approved on its name when:

- another repository answers to the name meanwhile (a rename or transfer);
- the name now leads to a different full name;
- it isn't the repository recorded for an earlier connection of theirs.

In those cases an earlier approval of theirs goes back to an admin too.

### When an admin decides

Otherwise a Mynt admin decides, and the builder is told why (`why`):

- no verified GitHub account is linked to their sign-in (with `manage_url`, where to link one);
- the account can't push (its permission);
- GitHub is unreachable or erring.

An admin's rejection stays. Reconnecting, any number of times, leaves a rejected connection rejected whatever GitHub says; only an admin lifts it, by approving it. An admin rejecting while GitHub is being asked wins.

Admins use `list_repository_requests` (pending by default). Each request shows who asked, their firm, the repository, the installation id, and the account the App's installation is on (login, and user or organization). They decide with `approve_repository_connection` (with a note) or `reject_repository_connection` (with a reason).

- Each decision names the request exactly as listed: its id, repository and installation id. A connection that changed in between gets no decision (a firm reconnecting its desk repository keeps the same id).
- Approving needs the request still pending. Rejecting also withdraws an earlier approval.

Every decision is audited, and the person who asked sees it with `repository_access_notices`.

### Checked again before builds use it

A connection approved on the builder's own push permission is checked with GitHub again before Mynt gives out a token for it, once GitHub's last answer is over 10 minutes old. That happens when a build starts, when a sandbox pushes, and when a verified build's pull request is opened.

- If the permission is withdrawn by then, the build opens no pull request and its verified work stays on its branch.
- If they can't push any more, their account is no longer linked, or the name leads to a different repository, the connection goes back to an admin (audited as `repository_access_withdrawn`).
- If GitHub, or the identity provider that says which GitHub account is theirs, can't be reached then, the approval stands. An answer that recently said yes isn't overturned by an outage, so builds don't stop when GitHub has a bad minute. The next check after it recovers decides.
- Connections an admin approved, and Mynt's managed repositories, aren't re-checked.

GitHub is asked sparingly:

- reconnecting an approved connection through the same installation within 10 minutes of GitHub's last answer asks nothing;
- one check reuses one short-lived token;
- each builder may run 10 checks a minute (`connect_repository` says when to try again).

### What waits for approval

- A builder's `connect_repository` (per builder and repository) and a firm's desk repository (`connect_desk_repository`, per firm and repository) start `pending_approval`.
- Approving one never covers another builder's or firm's connection to the same repository.
- `set_app_repository` uses the builder's connection, so it needs that connection approved too.
- Mynt's managed repositories (each app's own) are exempt: they are approved as Mynt creates them.

Until a connection is approved, these are refused with "Waiting for an admin to approve access to `<repo>`" (or "An admin rejected access to `<repo>`"):

- `start_build` with a repository, `continue_from` and `reopen_sandbox`;
- the build worker, right before the push token, and again before Mynt opens a build's pull request;
- desk jobs, explorations and their adoption;
- `deploy_app`, and hosting's source fetch.

A desk job is pinned to the desk repository it started on. If the firm reconnects its desk to another repository mid-job, the job fails, even when that one is approved too.

### Reconnecting

- An approval is kept only when the same repository (same id) is connected again through the same installation.
- A new repository, a reinstalled App (a new installation), or a request still pending is a new request, checked with GitHub again.
- A rejected one stays rejected.
- An admin's approval doesn't expire. One GitHub gave is checked again as above.

### Connections made before the check

Connections made before this check existed became `pending_approval`: the check fails closed. Builds without a repository, and Mynt's managed repositories, keep working.

On a server upgraded across that change:

- every existing builder connection and desk repository needs an admin's approval before its next build, desk job or exploration;
- apps hosted from those repositories lose their source token, so they can't be redeployed or rebuilt on the VM until their connection is approved;
- builds and desk jobs already queued fail at their next step if their connection isn't approved by then.

Go through `list_repository_requests` straight after such a deploy.

### Managed repositories

Managed repositories are the default. When a build names no `repository`, its app's builds push to the app's own repository.

- **Created by Mynt.** On the app's first build, Mynt creates a private repository on its git host (`core/src/git-host.ts`), named by the app's id only (`mynt-app-<app_id>`), with a first commit so pull requests have a base.
- **Works like a connected repository.** Builds push their branch there, Mynt opens the verified pull request there, `deploy_app` fetches the verified commit from it, and `continue_from` carries on in it.
- **Cloning.** `get_app_repository` says where an app's code lives and, for a managed repository, gives a read-only token (one hour) to clone it.
- **Listed.** `list_repositories` marks a managed repository `managed`.

A managed repository is reachable only through its app. One guard covers every path that connects a repository by name: `connect_repository`, `set_app_repository`, a firm's desk repository (`connect_desk_repository`, and so the desk's explorations), and a build naming a repository. It refuses any managed repository, except the caller's own app's in a build of that app.

- A repository counts as managed if it's in the managed organization by name, or if Mynt ever created one under that name.
- Mynt keeps every name it creates in `managed_repository_names`: the name only, kept after the app is removed. That covers a name the host still redirects after the organization was renamed.
- The check fails closed: a database error refuses the connection. Only a table that doesn't exist yet counts as "none recorded".

### Switching an app's repository

`set_app_repository` switches an app's next builds to one of the builder's own connected repositories. It also switches back to the app's own managed repository, which is the only managed repository it accepts. It works whether or not managed repositories are on: with them off, it is how an app gets a default repository.

- Builds already made stay in the managed repository. `get_app_repository` still gives its clone credential, and `continue_from` on one of those builds says to push its branch to your own repository first.
- `remove_app` drops the app's repository record and the builder's access to its managed repository. The repository itself is left on the host.

### Setting up managed repositories

On the host's side (the GitHub adapter, `GitHubRepoHost` in `core/src/github.ts`), the operator:

1. Creates a GitHub organization for managed repositories.
2. Installs Mynt's GitHub App on it for all repositories, with Administration (write) as well as contents and pull requests (write).
3. Sets `BUILD_MANAGED_REPO_OWNER` to the organization's name.

Without `BUILD_MANAGED_REPO_OWNER`, a build without a repository gives a preview and no push.

## Agent workspaces

Every hosted agent is steered by a folder in this repository, never by prompts in the code. An agent's folder is its agent workspace.

When an agent starts, Mynt copies its folder into the sandbox and makes it the agent's working directory. Claude Code picks up its `CLAUDE.md` and skills from there, the skills call the folder's scripts, and the job's data arrives under `job/`. To improve an agent, change its folder.

| Folder under `core/workspaces/` | Agent |
| --- | --- |
| `coding-build/` | The builders' coding agent: `CLAUDE.md`, `.claude/agents/` (its team), skills, `templates/mynt-app` (the Compose app) and scripts |
| `build-audit/` | The audit-only agent in a build's clean verification sandbox, and the reviewer of a [production code review](#the-production-code-review) (`maxwell-static-audit`) |
| `staging-review/` | The one reviewer of a [staging code review](#the-staging-code-review) (`security-review`, and the review method under `.claude/commands/`; both vendored, MIT) |
| `product-desk/` | The product desk agent, which designs models in the firm's repository (`model-contract`, `financial-modelling`) |
| `algorithm-explorer/` | The explorers that try to improve one decision algorithm of a product, with their angles in `angles.json` |
| `governance-review/` | The Mynt admins' review agent: checklists, register skills and evidence scripts |
| `connector/` | The business-development agent: prospecting, outreach, replies and consent, introductions |
| `program-audit/` | The independent auditor of a Solana program a firm wants on mainnet |
| `program-red-team/` | The agent that attacks that program from outside, with only its bytes and its interface description |

Whatever an agent produces, Mynt checks it itself afterwards:

- **builds:** a clean-sandbox verification;
- **the desk:** running the agent's code;
- **reviews:** re-verifying quotes and computing the recommendation;
- **the connector:** the rules in `send()`.

The two program agents are part of the [mainnet program gate](solana-programs.md#mainnet-program-gate).

## Hosting

Builders can run their apps' financial part on Mynt: the server that holds the app key, calls contract actions and handles webhooks.

There are two modes:

- **Direct hosting on Freestyle** is the default whenever `FREESTYLE_API_KEY` is set.
- The legacy **gateway mode** (`HOSTING_GATEWAY_*`) is used only without Freestyle.

A workspace's owners and admins turn hosting on with `request_hosting`, and `hosting_status` shows the workspace's hosting, the apps it hosts, each one's public address and what runs (`online`: each image by its digest, as the app's machine verified and loaded it). `deploy_app(app_id, build_id)` takes only a build that passed Mynt's verification.

**Deploy by digest.** On a Mynt that keeps images, a build goes online by its [release](#build-once-the-release), and the app's machine builds nothing:

1. Mynt checks the release against its release key again: the manifest's signature, the provenance, the verification summary, and that each stored image is the one they name. A build without a release, with one that no longer verifies, or whose images were removed is refused before any machine is asked.
2. Mynt hands the machine the signed manifest, its signature, the public key, the Compose file as it is in the verified source (pointed at the release's images, never to pull or build), and one link per image archive that works for twenty minutes.
3. The machine checks the signature with `openssl` before it fetches anything, fetches each archive, checks its SHA-256 against the signed manifest, and only then loads it. A signature or a digest that doesn't match stops the deploy with a line saying which, and nothing that was running is touched.
4. Only then are the containers started, from the loaded images.

The machine holds no credential for the image store and reaches it only while a deploy runs. It needs neither GitHub nor a package or container registry, so none of them is on its allowlist. A Compose file that reads files from the repository at run time (`env_file`, or a config or secret from a file) can't run this way and is refused by name: the machine has the images, not the source.

**Rolling back.** `rollback_deploy(app_id)` puts back the build that was online before the one that is now, from the same stored archives, verified again; nothing is rebuilt. Who may, and what the build must pass, are `deploy_app`'s rules. It is refused when no other build has been online, or when that build's release no longer verifies. (`rollback_app` is a different tool: it restores an earlier release of the app's definition.)

**Apps already online** keep running as they are. On a Mynt that starts keeping images, an app that was built on its machine shows `online.from: built_on_machine` until its next deploy, which must be of a build that has a release.

### Who puts a build online

It depends on the app's stage.

| Stage | Who may `deploy_app`, `undeploy_app`, `restart_app` and `app_run` | Which builds go online |
| --- | --- | --- |
| Idea, Staging | Any member of the app's workspace | Any build of the app that Mynt verified |
| Production | Only the workspace's owners and admins | A build that Mynt verified and that passes the production checks about the build |

`app_status`, `app_logs` and `hosting_status` stay every member's in every stage.

An app in Production serves real customers on a live key, so what is online there, and what runs inside it, changes the way its stage does: by an owner or admin, after Mynt's own checks.

**The checks a build must pass in Production.** They are promotion's own checks (see [Checks to move to production](workspaces-and-sign-in.md#checks-to-move-to-production)), read for the build that is going online rather than the one that was online when the app was promoted:

- it is a build of this app that Mynt verified;
- `audit_passed`: its independent audit found no critical or high issue. A build no audit ran on only warns, as in promotion, unless the app moves value;
- `audit_findings`: it has no open critical or high audit findings;
- `production_code_review`: its own [production code review](#the-production-code-review) is complete with no critical or high finding, or a Mynt admin recorded an exception for this build. An older build's review doesn't count, and a review still running refuses the deploy like a failed one. An owner or admin asks with `request_production_review` before deploying it;
- `admin_signoff`, when the app moves value: a Mynt admin signed off this very build. An owner or admin asks with `request_promotion_signoff` before deploying it; see [Production sign-off](workspaces-and-sign-in.md#production-sign-off).

A check that fails, or a sign-off still waiting, refuses the deploy. The refusal lists each failing check in the words `get_promotion_checks` uses, and the build that is online stays as it is.

**What isn't checked again at a deploy.** The production checks that aren't about the build:

- hosting health and webhook deliveries are what a deploy repairs, so they can't be asked of it first;
- licences, program agreements and the mainnet program gate are about the app's products and programs, the same whichever build runs. They are enforced where they act: a live key isn't served a product without a signed agreement (see [Production needs program agreements](agreements.md#production-needs-program-agreements)) or one with no firm behind it, and programs reach mainnet through their own gate.

A production app that stops meeting any of them is flagged in `get_workspace_attention`, and a build that fixes it can still go online. A service differs: its new build takes over only when its terms and its firm's licence also hold, because taking over is what lists it (see [Services](services.md)).

**Refused attempts are audited.** Each is in the audit trail with who tried and why: `deploy_app_refused`, `undeploy_app_refused`, `app_restart_refused` and `app_exec_refused`. The reason is `production_needs_owner_or_admin` or, for a build, `production_checks` with the failing checks' ids. A refused command is never recorded.

**No automatic deploys.** Nothing puts an app's build online but `deploy_app`: a build that Mynt verifies is not deployed by Mynt itself, in any stage. The one thing Mynt switches by itself is a service's new build, and only under the service's own rule.

### Put online

In Mynt Studio, the app's top bar shows where the app stands: Online at its address, Deploying or Not online. Beside it is the Put online button.

1. Put online opens a sheet. It shows the app's newest verified build, the repository and commit it deploys, what happens and, once the app is online, what is online: each image with its digest, the SHA-256 of its archive and its size, and when the app's machine checked Mynt's signature (or that the machine built the commit itself, on a Mynt that keeps no images).
2. Confirming turns the workspace's hosting on if needed (`request_hosting`, for owners and admins), then hosts the build with `deploy_app`.
3. The sheet follows the deploy until the app answers at its address.

For an app in Production the sheet says up front what applies (see [Who puts a build online](#who-puts-a-build-online)):

- A member reads that only the workspace's owners and admins put a build online there, and the confirm button is off.
- An owner or admin reads which checks Mynt makes of the build first. If Mynt refuses, the sheet shows its refusal in its own words, with each failing check.

When the app already runs an older build, the confirm button reads "Put the new build online".

A build that pushed nowhere can't be hosted, because Mynt has no commit to fetch. The sheet says so and offers Choose repository for the app's next build.

The builder chat shows the same Put online action after a build ships. The app uses a sandbox key until it is in Production and published.

### Direct hosting on Freestyle

With `FREESTYLE_API_KEY` set, Mynt drives [Freestyle](https://www.freestyle.sh) VMs through Freestyle's API, one VM per hosted app, instead of a tunnel.

**The app's key is never on its VM.**

- Calls to Mynt's API get the app's key added on the way out by Freestyle's edge as `X-Mynt-App-Key`, from a rule only Mynt can write. The rule reads back masked.
- Mynt honours that header only next to the placeholder bearer of the same environment, and never on `/v1/client/*`. A customer's client session is therefore never swapped for the app's key.
- Anything the app sends to Mynt's other routes carries the key, so an app must never forward callers' requests there. The starter app's web server forwards only `/v1/client/*`, and the compliance reviewer and readiness checks hold every build to that.
- The app holds a placeholder of the right shape (`mynt_<env>_injected_at_edge`). It trusts the edge's CA through the VM's bundle, mounted read-only (`SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS`, `REQUESTS_CA_BUNDLE`, `CURL_CA_BUNDLE`).
- A VM per app is what lets each app's calls carry its own key.

**The VM starts with nothing in and nothing out.**

- Its first boot may reach only gVisor's release host, to install its pinned, checksummed release.
- After that its egress is exactly the app's allowlist, as per-domain rules that pass TLS straight through. Only Mynt's host is terminated, to add the key.
- The image store's host is added only while a deploy runs, and removed when it ends, whether it passed or was refused.
- On a Mynt that keeps no images, the hosts a build needs (GitHub and the package and container registries) are on the allowlist too; the npm registries, which Freestyle's edge can't carry yet, are allowed by their own addresses.

**Deploying** runs the build's release on the app's VM as a detached job (see [Hosting](#hosting): the signature and each digest are checked before anything starts). The store's links travel as the job's environment, never its text, and are scrubbed from anything shown. On a Mynt that keeps no images the job fetches the verified commit and builds it instead, and the source token travels the same way. Containers run under gVisor, read-only, with no capabilities and limited CPU and memory, and the VM is a Firecracker microVM of its own.

**Serving.** Each app (each labelled Compose service) gets a public HTTPS route, `https://mynt-<app>.style.dev` or `<app>.<HOSTING_APPS_DOMAIN>`, straight to its port.

**The builder logs in.** `vm_access` returns SSH commands for their own Linux user (in the docker group, no sudo) on each of their apps' VMs, valid for a few hours. They work as VS Code Remote-SSH hosts too, and new logins revoke the last.

**A service's signing secret.** A [service](services.md#the-endpoint-and-the-signing-secret) is handed its vendor signing secret as `MYNT_VENDOR_SIGNING_SECRET` in the deploy job's environment, the only hosted setting besides Mynt's own. A new build of a service goes online on a second VM beside the one serving, with a secret of its own, and takes over only after Mynt's test passes (see [A new build and conformance](services.md#a-new-build-and-conformance)). Calls from Mynt to a service's address never pass the edge rule that adds a key: that rule covers only a project's own calls out to Mynt.

**The kill switch** pauses every app VM. `undeploy_app` deletes the app's VM, which takes its rules and key with it.

### Gateway mode

Gateway mode gives each builder one VM that is never reachable from the internet or from the platform's network.

- **First boot.** The VM installs Docker, gVisor and WireGuard, then generates its own WireGuard key, which never leaves it.
- **Registration.** It registers with a one-time token (`POST /v1/hosting/bootstrap`). Mynt then locks its cloud firewall down to WireGuard to the gateway, and nothing else in or out.
- **All traffic goes through the tunnel.** The gateway forwards nothing directly. Its egress proxy reaches only Mynt's API, GitHub, package registries and the hand-off hosts of the app's products.
- **Deploying.** The VM's agent polls its policy (`GET /v1/hosting/policy`). On a Mynt that keeps images the policy carries the build's release: the signed manifest, its signature, the public key and a link to the image's archive that works for twenty minutes (minted for each answer, fetched through the gateway's proxy). The agent checks the signature, then the archive's SHA-256 against the manifest, and only then loads and runs it; it builds nothing. Otherwise the policy gives it the verified commit and a read-only, short-lived token to fetch it, and the agent builds the image. Either way it gets the app's dedicated key (stored sealed) and runs the app under gVisor: read-only, with no capabilities, and limited CPU and memory.
- **Serving.** Customers reach the app at `<app>.<HOSTING_APPS_DOMAIN>`, through the edge and the tunnel.
- **The kill switch.** A Mynt admin's `suspend_tenant` takes the VM off the gateway at once (peers, routes and egress) and powers it off. `resume_tenant` brings it back, and `undeploy_app` stops a single app. `list_tenants` lists every hosting VM with its status, its tunnel address and the apps it runs.

[`deploy/host/hosting-gateway.sh`](../../deploy/host/hosting-gateway.sh) sets up the gateway on the host that runs Mynt. A timer re-syncs it every minute from `mynt hosting wg-peers`, `egress-allowlist` and `routes`.

Gateway mode is enabled with `HOSTING_DO_TOKEN`, `HOSTING_GATEWAY_ENDPOINT`, `HOSTING_GATEWAY_PUBLIC_KEY` and `PUBLIC_URL`. DigitalOcean is the first provider.

### Working with a hosted app

Builders reach their app's container through Mynt.

| Tool | Does |
| --- | --- |
| `app_status` | State, health, restarts, CPU and memory |
| `app_logs` | The app's logs |
| `app_run` | A command inside the app's container, under gVisor, never on the VM itself |
| `restart_app` | Restarts the app |

For an app in Production, `app_run` and `restart_app` are for the workspace's owners and admins only: a command can read what the app holds for real customers, and a restart interrupts them. `app_status` and `app_logs` stay every member's. See [Who puts a build online](#who-puts-a-build-online).

Mynt runs each one on the app's VM, only against that builder's own app container, and posts the result back, scrubbed of secrets. Under direct hosting they run at once. In gateway mode, the VM's agent claims the request over the tunnel within a few seconds. Every request is audited.

## Campaigns

Promoting a financial product is a regulated act, and Mynt treats it as one.

### Segments and campaigns

- **Segments** pick consumers by what they currently hold: `enrolled_in`, `enrolled_in_lines`, and `not_enrolled_in` for cross-sell. Tools: `create_segment`, `list_my_segments`.
- **Campaigns** target a segment (or everyone) on chosen channels, with up to 5 copy variants for A/B tests. Tools: `create_campaign`, `update_campaign`, `list_my_campaigns`.

### The lint

`lint_campaign` checks every variant against its products.

- It blocks guaranteed or risk-free claims for products that can lose value.
- It requires a market-risk disclosure for market-linked products.
- It requires interest and fee disclosure for credit.

`launch_campaign` refuses copy that fails.

### Going live

- A campaign over the launcher's own (or their firm's) products, or the open reference catalogue, goes live once its copy passes the lint.
- A campaign over another builder's products becomes `pending_approval` and lands in that builder's inbox (`list_requests`, `review_request`). It goes live when every product's builder approves, and drops back to draft on any rejection.
- `pause_campaign` and `end_campaign` stop one. Mynt admins can list and pause any campaign (see [Oversight](platform-admin.md#oversight)).

### Attribution

Live campaigns show up in consumers' `list_offers`. Each consumer always sees the same variant, and `enroll_in_product` with the offer's `campaign_id` is attributed.

`get_campaign_metrics` reports audience, enrolments, conversion, and results per variant and per product.
