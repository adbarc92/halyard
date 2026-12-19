# Halyard

**An event-driven release coordinator that models each platform's release in a launch — iOS,
Android, web, desktop — as a durable state machine.**

Shipping the same feature to four platforms isn't a pipeline. A pipeline is a single linear
run, and that model breaks the moment mobile review enters the picture: no CI job can sit open
for the hours-to-days an App Store review takes. Halyard replaces the pipeline with an
**event-driven state machine backed by a durable, git-backed coordinator** — CI, store-review
polls, the flag provider, and Sentry are all just event sources on the same bus. A *halyard* is
the line you haul to raise a flag; here the **flag flip, not the store approval, is the real
launch**, and raising it is a deliberate human action: `halyard flip --flag launch.aurora.offline_sync --state on`.

Built as a reusable spine (CLI + library + CI workflows) for a multi-app shop. Runs **fully
offline** with git-backed defaults — `npm run demo` walks a real launch end-to-end in a temp
dir, no accounts required.

> **30-second tour:** the [state machine](#the-state-machine) · how it
> [recovers from failed transitions](#failure--recovery) · the [quickstart](#quickstart) ·
> an [honest status](#status--what-is-real). Full design rationale lives in
> [`design.md`](design.md); this README is the operator manual below the fold.

---

## The state machine

Every release moves along the edges below and no others. The graph is defined once, in code, as
[`LEGAL_TRANSITIONS`](src/halyard/coordinator/state-machine.ts); this diagram is **checked
against that map by a test** ([`tests/state-diagram-doc.test.ts`](tests/state-diagram-doc.test.ts)),
so it can never silently drift from the machine it documents.

```mermaid
stateDiagram-v2
    [*] --> tagged
    tagged --> built
    tagged --> dead
    built --> tested
    built --> dead
    tested --> uploaded
    tested --> dead
    uploaded --> in_review
    uploaded --> shipped_dark
    uploaded --> rejected
    uploaded --> live
    uploaded --> staged
    uploaded --> dead
    in_review --> shipped_dark
    in_review --> rejected
    in_review --> dead
    rejected --> in_review
    rejected --> shipped_dark
    rejected --> dead
    shipped_dark --> live
    shipped_dark --> staged
    shipped_dark --> dead
    staged --> live
    staged --> dead
    live --> rolled_back
    rolled_back --> live
    rolled_back --> dead
    dead --> [*]
```

- `shipped_dark` is a **real resting state** — the build is live but the flag is OFF; it can
  sit there for days.
- `live` is reached by the **flag flip** (a human action), projected by the flag poll.
- `staged` is entered only by the **auto-release policy** (off by default; see
  [Auto-release](#auto-release-after-the-first-launch)): the dark build is in a staged rollout
  behind health gates. It reaches `live` when the last stage passes, or `dead` when a gate
  fails (a failed build that never went live cannot be re-flipped live).
- `dead` is the only terminal state; any pre-`live` state can fail into it.
- The machine tolerates **lossy polling** (a review poll may observe `uploaded → shipped_dark`
  or `uploaded → rejected` without the intermediate `in_review`) and **re-entry** (resubmit
  after rejection, re-flip after rollback — recorded as `in_review#2`, `live#2`).

One shape serves all four surfaces; web/desktop collapse the review states (`uploaded → live`
directly) but never leave the set.

### Failure & recovery

A transition can fail three ways, and each recovers **without a human untangling a
half-migrated record** — the coordinator is a projection of external truth, so a failed step
simply leaves the record at its last good state and a later pass resumes it, idempotently:

| Failure | What the machine does | Recovery | Proof |
|---|---|---|---|
| **A step's action fails** (e.g. the upload runs but emits no build id) | the record stays at its last good state (`tested`) — it never claims the state it didn't reach | re-running resumes and advances (`→ uploaded`), with **no duplicate transition** | [`recovery.test.ts`](tests/recovery.test.ts), [`deploy-failure.test.ts`](tests/deploy-failure.test.ts) |
| **A poller throws** (expired creds, provider 5xx) | the error is captured in the reconcile report; the sweep is **not** halted and the record is **not** corrupted | the next sweep, once the source is healthy, applies the delta | [`recovery.test.ts`](tests/recovery.test.ts), [`reconcile.test.ts`](tests/reconcile.test.ts) |
| **An illegal / duplicate transition is proposed** | it is rejected *without being written* (`reason: "illegal" \| "duplicate"`) | the record is untouched and still reaches its real next state on a legal proposal | [`recovery.test.ts`](tests/recovery.test.ts), [`state-machine.test.ts`](tests/state-machine.test.ts) |

The domain-level recovery loops — **resubmit after a store rejection**
(`rejected → in_review → shipped_dark`) and **re-flip after a rollback** (`rolled_back → live`)
— reuse the same idempotent, attempt-qualified machinery
([`reentrancy-deep.test.ts`](tests/reentrancy-deep.test.ts)). Every transition carries a
`(release_id + transition)` dedup key, so double-fires collapse to one and reconciliation is
replayable.

---

## Quickstart

```bash
npm install            # also builds dist/ via the prepare script
npm test               # the full offline suite (vitest)
npm run demo           # walk a real launch end-to-end in a temp dir — no accounts needed
```

The demo runs the real spine — build → deploy → flip → `live` → publicity — against git-backed
defaults, so you can see the whole state machine move without wiring a single provider. Then:

```bash
npm run halyard -- app init --name "My App" --slug myapp --surfaces web   # scaffold apps/myapp/app.yml
npm run halyard -- status                                                 # why each release is where it is
```

---

## Status — what is real

Honest about what's proven versus what's stubbed, because a readiness claim only counts if a
command backs it:

- **Green and offline by default.** Build clean; the full suite (470 tests in CI) passes with no
  network and no credentials — git-backed flag client, file publisher/notifier, deterministic
  drafters/classifiers. The entire spine is runnable and testable offline.
- **Live clients sit behind ports.** App Store Connect, Google Play, Sentry, a remote flag
  provider, and the Anthropic drafting agents implement the same interfaces and swap in when
  their secrets are present. They're exercised in CI/production, not the local suite.
- **Deterministic gates.** No model ever decides ship / promote / flip / post — agents only
  draft and classify into queues; humans approve; deterministic code executes.
- **Partial by design.** Desktop macOS signing (Developer ID notarize + staple) runs today;
  Windows Authenticode is built but ships **disabled**. This is a single-operator tool (CLI +
  library + CI workflows), not a hosted service.
- **Config, not fixtures.** The repo ships one example app (`apps/aurora`) and a spine that
  discovers `apps/<slug>/app.yml` at runtime — you bring your own app catalogue as config.

### Limits

What the claims above do **not** cover, checked against the code rather than the intent:

- **A failed gate kills a release, not a launch.** There are two gates — the build command's
  exit code and the test command's exit code ([`gates.ts`](src/halyard/coordinator/gates.ts)).
  When either is non-zero the release for *that surface* ends at the terminal `dead` state,
  the deploy step never runs, and `release run` exits non-zero. Proof, on all four surfaces
  and through the CLI: `npx vitest run tests/gate-fail-closed.test.ts`
  ([`gate-fail-closed.test.ts`](tests/gate-fail-closed.test.ts)). A *launch* has no state of
  its own: it is not marked failed, its other surfaces' releases carry on, and `halyard flip`
  checks no release state — flipping the flag ON still takes the surviving surfaces `live`
  (the `dead` one stays `dead`).
- **`dead` is final only where the record survives.** The state machine rejects every
  transition out of `dead`, and `release run` refuses to re-run a release whose record is
  `dead` — no build, no test, no deploy, non-zero exit (same test file). But in `release.yml`
  the commit-state step is skipped when `release run` fails, so a `dead` record written in CI
  is **not** committed back to `main`: re-running that workflow starts from a fresh record and
  judges the gates again. The red workflow run is the durable trace of a gated-out release.
- **App registration is one directory of `<slug>/app.yml` files.** `reconcile`, `maintenance`,
  `triage`, `preflight` and `payments verify` read `apps/` under the working directory unless
  given `--apps-dir <dir>` or an `apps_dir` key in the config; `release run`, `launch create`,
  `flip` and `reconcile` also take a single `--app-config <path>`. The web console honors
  `apps_dir` too, resolved against its config root. `app init` still scaffolds into `./apps`
  unless given `--apps-dir <dir>`; it ignores `apps_dir`. In a clean checkout the catalogue is
  the one example app with no release
  records — `reconcile` reports
  `"apps": ["aurora"]` and `"scanned": 0`. Acting across more than one app needs a Pro licence
  or the self-host entitlement.

---

## Five invariants (held everywhere)

1. **The coordinator is a projection, never an authority.** It polls external systems (App
   Store Connect, the flag provider, Sentry) and reconciles deltas into local records; it
   never assumes its own copy is truth.
2. **Gates are deterministic booleans.** No model ever decides ship / promote / flip / post.
   Agents draft and classify into queues; humans approve; deterministic code executes.
3. **Every transition carries a `(release_id + transition)` dedup key.** Handlers are
   idempotent and replayable — double-fires collapse to one transition.
4. **Config holds secret *references* (`SECRET:NAME`), never values.** They resolve from a
   secret store at runtime; a credential is never written to a file, record, log, or URL.
5. **Owned vs third-party is the publicity safety boundary.** Owned channels (blog, waitlist
   email) auto-publish on a light gate; third-party social only drafts and stages — the post
   button stays a human action. Publicity fires on the `live` (flag-flip) transition.

---

## Architecture

```
src/halyard/
  config/        Zod schemas + loader; SecretRef; app discovery; backend guard
  contracts/     Launch, Release, Proposal schemas + the state enum
  coordinator/   record store, state machine, reconcile engine, launch store,
                 proposals queue, graduation, changelog, approve, sources/ (ASC + Play + flag polls)
  surfaces/      common adapter interface + web / ios / android / desktop (Tauri) adapters
  flags/         flag provider port + git-backed (file) and HTTP clients
  publicity/     drafters, channel gate, publishers, notifier, announce policy, fan-out, voice canon
  agents/        triage classifier, rejection drafter, narrative-seed drafter (all propose-only)
  maintenance/   cert-expiry, platform-deadline, Renovate watchers
  secrets/       SECRET:NAME → value resolution (from env at runtime)
  cli.ts         the `halyard` command
state/           git-backed records: launches/ releases/ proposals/ flags/ publicity/ notifications/
canon/voice/     accreting corpus of approved posts (the brand-voice moat)
.github/workflows/  ci, release, reconcile, maintenance
fastlane/        iOS + Android lanes
```

**The spine is project-agnostic.** Per-project differences live in `apps/<slug>/app.yml` +
secrets; surface adapters share one interface so the coordinator is surface-agnostic.

---

## CLI

```
halyard app init [--name <name>] [--slug <slug>] [--surfaces ios,android,web,desktop] [--force]   # scaffold apps/<slug>/app.yml (alias: onboard)
halyard release run --app <slug> --surface <web|ios|android> --version <v> [--commit <sha>] [--work-item <owner/repo#N>]... [--app-config <path>] [--workdir <dir>]
halyard reconcile [--apps <slug,slug>] [--apps-dir <dir>] [--app-config <path>]   # omit --apps to scan every apps/<slug>/app.yml
halyard launch create --app <slug> --feature <f> --title <t> [--narrative <n>] [--tier launch] [--announce per_surface|first_surface|all_surfaces] [--work-item <owner/repo#N>]... [--by <who>] [--app-config <path>] [--workdir <dir>]
halyard launch link --launch <id> --release <id>
halyard flip --flag <key> --state on|off [--app <slug>] [--app-config <path>]   # the human gate / launch moment
halyard maintenance [--apps <slug,slug>] [--apps-dir <dir>]
halyard triage [--apps <slug,slug>] [--apps-dir <dir>]               # out-of-band crash triage (see sentry-alert.yml)
halyard status [--stuck] [--release <id>]          # why each release is where it is (what it's waiting on)
halyard payments verify [--apps <slug,slug>] [--apps-dir <dir>]       # verify payment-processing config (read-only)
halyard preflight [--apps <slug,slug>] [--apps-dir <dir>] [--probe off]  # production-readiness across every third-party integration
halyard queue [--all]                              # the approval queue (open by default)
halyard approve --proposal <id> [--text "final copy"]   # records approval; never auto-posts
halyard first-launch record --app <slug> --release <id> --by <name>   # the owner did this app's first launch by hand
halyard autorelease [--apps <slug,slug>] [--apps-dir <dir>] [--app-config <path>]   # one pass of the auto-release policy (off by default)
```

- `app init` (alias `onboard`) scaffolds `apps/<slug>/app.yml` for the chosen surfaces — every
  credential as a `SECRET:NAME` ref, every operator identifier as a `REPLACE_ME` marker (it never
  writes a real secret). It prints the secrets to set, then runs `preflight --probe off`. Fully
  flag-drivable; omitted fields are prompted for at a terminal. `--force` overwrites.
  - **Minimum to scaffold an app — exactly three inputs:** `--name` (any non-empty string),
    `--slug` (lowercase, must start with a letter, only `a-z0-9_`), and `--surfaces` (≥1 of
    `ios,android,web,desktop`). Everything else has a default (`--apps-dir` → `apps`, `--force`
    → off) or is auto-scaffolded. Smallest call:
    `halyard app init --name "My App" --slug myapp --surfaces web`.
  - **Minimum to actually *launch*** then depends on the surface: fill the `REPLACE_ME` markers
    and set the `SECRET:NAME` refs `init` prints. **`web` is the only surface launchable without a
    developer-program account** (just Cloudflare + Sentry); `ios` additionally needs
    `bundle_id`/`asc_app_id`/`team_id` + Apple/ASC + match secrets, `android` a Play
    service-account secret. Validate with `preflight --probe off` (config-only) then `preflight`
    (live) — see [Going live](#going-live).
- Every command except `app init` and `license` also takes `--config <path>` (the org config,
  default `halyard.config.yml`); every command that reads or writes records also takes
  `--state-dir <dir>` (default: the config's `coordinator.state_dir`). `--app-config <path>`
  (default `<apps dir>/<slug>/app.yml`) points `release run`, `launch create` and `flip` at one
  app's config; `reconcile --app-config <path>` reconciles only that app (it cannot be combined
  with `--apps` or `--apps-dir`, exit 2); `--workdir <dir>` (default `.`) is the checkout
  `release run` builds from and `launch create` drafts a narrative from.
- `--work-item <ref>` names the work item a release or launch ships, and may be repeated. The
  form is `owner/repo#N`, optionally followed by one alias in the same value
  (`--work-item "owner/repo#12 tt:79543641f61630ca"`). `release run` stores the refs in the
  record's `external_refs.work_items` and `launch create` in the launch's `work_items`. A ref
  repeated in one command (same `owner/repo#N`) is kept once. For a release, a ref already on the
  record is not added twice when `release run` is re-run. Rerunning `launch create` does not add
  to the launch: it replaces the launch, so its `work_items` are only the ones given on that
  run, and the rest of the launch is rebuilt from that run too (its `releases` list starts empty
  again).
- `release run` writes `--commit` and the work items when it first creates the record, so a
  release that dies at build or test still carries both. A re-run of the same version appends
  any new work item; a re-run with a different `--commit` exits 1, names both SHAs, and leaves
  the record unchanged — cut a new version for a new commit. A missing `--commit` never conflicts.
  A short SHA agrees with a longer one it is a prefix of, and the record keeps the longer one, so
  once a full SHA is recorded the commit must match it exactly.
- Each `status` row carries the release's `commit_sha`, `work_items` (empty if none) and
  `launch_id` (null for a release not linked to a launch). Its 15-key JSON shape is pinned by
  [`tests/contracts/status-row.contract.json`](tests/contracts/status-row.contract.json) and
  guarded by [`tests/status-contract.test.ts`](tests/status-contract.test.ts); run
  `npm run contract:hash` to print its LF-normalised SHA-256 fingerprint for external consumers.
- Each command accepts only the flags listed above. Any other flag is an error: the command
  prints the unknown flag and the flags it accepts to stderr and exits 2 before doing any work.
  No command takes a positional argument after its subcommand either: a stray token (`halyard
  status stuck`, or the `tt:abc` of an unquoted `--work-item owner/repo#12 tt:abc`) is named on
  stderr and exits 2 the same way. Quote a flag value that contains a space.
- `reconcile` prints the app slugs it covered as `apps`, ahead of the sweep report — `scanned`
  counts release records, not apps.
- `--apps-dir <dir>` points `reconcile`, `maintenance`, `triage`, `preflight` and
  `payments verify` at a catalogue kept elsewhere, e.g. a git-ignored private one:
  `halyard reconcile --apps-dir apps.private`. `--apps <slug>` resolves inside the same directory.
  The usual setup is to run halyard from an ops directory holding `halyard.config.yml`, `apps/`
  and `state/`. A caller that cannot choose its working directory passes `--config <path>` and
  either `--apps-dir <dir>` or a top-level `apps_dir: <dir>` key in that config file (or
  `reconcile --app-config <path>` for one app). The apps directory is `--apps-dir` if given
  (resolved against the working directory), else the config's `apps_dir` (resolved against the
  config file's directory, matching the web console), else `apps`. An explicitly chosen apps
  directory that does not exist exits 2 naming the path before touching state, and `preflight`
  exits non-zero if zero apps are found. `apps_dir` also sets the default `--app-config` path
  (`<apps dir>/<slug>/app.yml`) for `release run`, `launch create` and `flip`.
- `release run` exits non-zero on a dead release; `reconcile`/`maintenance` exit non-zero
  (and emit `::warning::` annotations) if any poller/provider errored. A `maintenance`
  source that simply isn't configured (no cert secret, no deadlines calendar, no Renovate
  feed) is *skipped* — counted in `skipped`, annotated `::notice::`, and not an error.
- `launch create` without `--narrative` drafts a seed from recent Conventional Commits for
  you to edit.
- `approve` of a third-party `social_post` feeds the final copy into the voice canon — but
  you still post it yourself.

Run via `npm run halyard -- <args>` (or `tsx src/halyard/cli.ts <args>`).

---

## Configuration

Two layers — one org file, one file per app. Both validated against Zod; **secret fields
only accept `SECRET:NAME` references** (a raw value is rejected at load time).

- **`halyard.config.yml`** (org): coordinator backend + state dir + reconcile cron; the
  mobile approval webhook; the drafting model (`claude-opus-4-8`) + API key ref + voice
  canon dir; the channel registry (each channel's trust `class`, `gate`, optional
  `requires_tier`); default announce policy.
- **`apps/<slug>/app.yml`** (per app): version scheme / tag pattern; flag provider + naming
  (`launch.{slug}.{feature}`) + `graduate_after_days`; changelog source; the enabled
  surfaces with their signing/deploy details; Sentry triage thresholds; enabled channels;
  maintenance (cert watch, deadlines, Renovate `automerge` + `repo`).

See [`halyard.config.yml`](halyard.config.yml) and [`apps/aurora/app.yml`](apps/aurora/app.yml)
(the shipped example app — bring your own under `apps/<slug>/`).

---

## Deploy targets, toolchains & signing

Deploy is a **provider registry**, not a fixed target: each app picks a target per surface via
`surfaces.<surface>.deploy.target`, and the registry validates the block against that
provider's schema at load time. Adding a target = adding a provider module, never editing
another. Supported today:

- **Web:** `cloudflare_pages` (wrangler), `vercel`, `netlify` (netlify-cli), `fly` (flyctl),
  `github_pages` (gh), `aws` (terraform), the generic `command` escape-hatch, and `local_dir`
  (local verify).
- **Desktop:** `github_releases` (gh), `itch` (butler), `steam` (SteamPipe `steamcmd`; ships
  dark, never sets the `default` branch live), `command`, and `local_dir`.
- **Mobile toolchain** (`surfaces.<ios|android>.toolchain`): `match` (fastlane, default) or
  `eas` (Expo Application Services).
- **Desktop signing** (`surfaces.desktop.signing`, off by default): macOS Developer ID
  **notarize + staple** runs now; Windows Authenticode is built but ships **disabled**.

Invariants hold across every provider: no provider decides ship/flip (deploy lands at
`uploaded`; the flag flip projects `live`); runtime values go through `runArgv` with **no
shell** — the generic `command` target is the one exception (an operator-trusted config
string); and deploy tokens are read from the **environment** at runtime, never written to
config or logged. Full per-target config, the credential/env-var matrix, and an offline
walk of every family: **[docs/PROVIDERS.md](docs/PROVIDERS.md)**,
**[docs/CREDENTIALS.md](docs/CREDENTIALS.md)**, and `npm run demo`.

---

## Workflows

| Workflow | Trigger | Does |
|---|---|---|
| `ci.yml` | every PR / push to main | typecheck + the test suite |
| `release.yml` | `{surface}-v{version}` tag (or `{app}-{surface}-v{version}` for multi-app), or dispatch | build → test gate → deploy → write the release record |
| `reconcile.yml` | cron (`*/20`) | poll external truth, apply transitions, fire publicity + agents |
| `maintenance.yml` | daily cron | cert / deadline / Renovate watchers onto the same queue (set repo var `HALYARD_LIVE_MERGE=1` to arm patch/minor auto-merge) |
| `sentry-alert.yml` | `repository_dispatch: sentry-alert`, or dispatch | out-of-band crash triage — pages you in seconds, bypassing the reconcile cron (§5) |

All three state-writing workflows commit only their own changed records to `main`, rebasing
+ retrying so concurrent runs can't lose writes ([`scripts/commit-state.sh`](scripts/commit-state.sh)).

---

## Auto-release after the first launch

Off by default. The owner launches each app the first time by hand; after that, later releases
may go out on their own. Three things must all hold before anything moves:

1. the app's `release_policy.auto_promote` is `true` (absent or `false` = off);
2. the app has a first-launch record:
   `halyard first-launch record --app <slug> --release <id> --by <name>`. It is refused unless
   that release has been `live` and was not taken live by the policy, and it is never overwritten;
3. the release was tagged after that record and has a flag of its own (a launch flag shared
   with another surface's release stays with the human flip).

```yaml
# apps/<slug>/app.yml
release_policy:
  auto_promote: false        # the per-app switch
  stages: [10, 50, 100]      # percent per stage; strictly increasing, ends at 100
  soak_minutes: 60           # each stage must run (healthy) this long before the next step
  live_watch_minutes: 1440   # health is still watched this long after live
  health:
    crash_free_users_pct_min: 99.5
    min_sessions: 100        # fewer sessions = unknown = hold
```

`halyard autorelease` runs one pass. A dark build (`shipped_dark`, or `uploaded` on a no-review
surface) enters `staged` at the first stage; each healthy, soaked stage widens the rollout; the
last one flips the flag ON (`live`). A failing gate rolls back: from `staged` the store rollout is
halted, the flag left OFF and the release marked `dead`; from `live` the flag is flipped OFF
(`rolled_back`). An unknown reading holds. Each
step is sent through the approval notifier (`HALYARD_APPROVAL_WEBHOOK`) as an `auto_release`
notice; a rollback is left `open` in `halyard queue`. Turning the policy off freezes every rollout
where it is. The gates are thresholds, never a model (invariant #4).

Offline defaults: health is read from `state/health/<release_id>.json` (none = hold), and the
store-side percent is only recorded (`state/rollouts/<release_id>.json`). Live store drivers and
health sources are not built yet, and no workflow runs `autorelease`; scheduling it is the
switch-on step.

## Secrets (resolved from env at runtime — never config)

`SECRET:NAME` references resolve to the env var `NAME`. The workflows inject these from the
GitHub Actions secret store. Key ones:

- Drafting/agents: `ANTHROPIC_API_KEY` · Approval surface: `HALYARD_APPROVAL_WEBHOOK`
- iOS: `MATCH_REPO`, `MATCH_PASSWORD`, `ASC_KEY_ID`, `ASC_ISSUER_ID`, `ASC_PRIVATE_KEY`
- Android: `SUPPLY_JSON_KEY_DATA` · Web: `CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`
- Sentry: `SENTRY_AUTH_TOKEN` · Owned publish: `BLOG_PUBLISH_URL`, `EMAIL_SEND_URL`
- Audience ingest: `AUDIENCE_INGEST_URL`, `AUDIENCE_INGEST_TOKEN`. When both are set, owned-channel
  announcements go to `AudiencePublisher`, which POSTs them to the ingest service to wait for review
  there. It does not check the arm switch. If either is unset, publisher selection is unchanged.
  Programmatic callers can also pass an `AudiencePublisher` as the fan-out's optional `reviewBridge`.
  Third-party channels then still stage a local proposal, and are also sent for review
  (`channelMap` limits which channels are sent)
- Live flag provider: the base URL is per-app config (`apps/<slug>/app.yml` → `flags.api_url`);
  the token is the secret named by that app's `flags.api_key_ref` (e.g. `AURORA_FLAG_PROVIDER_KEY`)
- Toggles: `HALYARD_LIVE_PUBLISH`, `HALYARD_LIVE_MERGE`, `HALYARD_LIVE_FLAGS`
- Arm switch: `HALYARD_PUBLISH_ARMED=1`. Owned channels publish for real only when it is set to
  exactly `1`; a resolvable endpoint secret or `HALYARD_LIVE_PUBLISH` alone writes local records only

Where a toggle is unset, the relevant client degrades to a safe local default (git-backed
flags, file notifier, template drafter, dry-run merge) so nothing silently misbehaves.

---

## Going live

Halyard runs fully offline by default; going to production means wiring the real providers
and arming the opt-in toggles. Two runbooks cover it:

- **[docs/LAUNCH-READINESS.md](docs/LAUNCH-READINESS.md)** — every integration's secrets, the
  armed-vs-safe-default matrix, a coordinator go-live checklist and a per-launch go/no-go, and
  how to test each path without gambling a real launch.
- **[docs/OBSERVABILITY.md](docs/OBSERVABILITY.md)** — Sentry (or equivalent) configuration:
  the project/auth/threshold setup, and wiring the out-of-band crash-alert path
  (`repository_dispatch: sentry-alert` → immediate triage).
- **[docs/PAYMENTS.md](docs/PAYMENTS.md)** — payment processing as a configured third-party
  integration (verify-only; behind a port). Run `halyard preflight` to check it (and every
  other integration) is configured + reachable before go-live.

**Try it first, locally, with no accounts:** `npm run demo` walks the real spine end-to-end
(build → deploy → flip → `live` → publicity) in a temp dir — see **[docs/DEMO.md](docs/DEMO.md)**.

When you're ready to go live, follow the ordered **[docs/LAUNCH.md](docs/LAUNCH.md)** runbook.

---

## Licensing (open-core)

The core is free; a paid **Pro** tier unlocks AI agents, auto-merge, and multi-app. Licensing
is offline (an Ed25519-signed `HALYARD_LICENSE_KEY`, verified locally; fail-safe to free).
`halyard license` shows your tier. See **[docs/LICENSING.md](docs/LICENSING.md)**.

---

## Using Halyard as a library

Besides the CLI / workflows, Halyard can be imported by another project (a central hub) —
the engine is dependency-injected and the package root exports the whole feature matrix
(run releases, reconcile, fire publicity, read state, manage the queue) without shelling out.
See **[docs/INTEGRATION.md](docs/INTEGRATION.md)** for the import surface, port injection, the
`SecretStore` hook, and a minimal end-to-end example.

---

## Web console

Run `npm run web:dev` from a project root for a browser-based operator UI (release status,
approval queue, flag flip). It is **loopback-only by default**; set `HALYARD_CONSOLE_TOKEN` to
require a bearer token / login once the console is exposed (e.g. behind the hub or a reverse
proxy). See [docs/INTEGRATION.md](docs/INTEGRATION.md#web-console-head) for start command, port,
health endpoint, auth, and config root details.

---

## Development

```
npm install            # also builds dist/ via the prepare script
npm run typecheck      # tsc --noEmit (src + tests)
npm run build          # tsc -p tsconfig.build.json → dist/ (esm + .d.ts), what consumers import
npm test               # vitest (the full suite)
```

The git-backed defaults (file flag client, file publisher/notifier, env/template providers,
deterministic drafters/classifiers) make the entire spine runnable and testable offline.
Live external clients (App Store Connect, Sentry, Google Calendar, GitHub, a remote flag
provider, the Anthropic agents) sit behind the same ports and swap in when their secrets are
present — they're exercised in CI/production, not the local suite.
