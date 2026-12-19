# Changelog

All notable changes to Halyard are documented here.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [Unreleased]

### Added

- Distribution bridge hardening (Wave 1 Slice 2):
  - `AudiencePublisher` takes optional `defaultWorkItem`, which fills `externalRef.workItemId` when
    the release/launch has no work items, and optional `channelMap` (Halyard channel → audience
    platform). With a map, an unmapped channel throws an `unmapped channel` error before any
    request, and the token never appears in the error. New `supportsChannel(channel)` helper.
    Without these options, behaviour is unchanged.
  - Optional `reviewBridge` on `FanoutDeps` / `PublicityDeps` (`ReviewBridge`: `publish` plus an
    optional `supportsChannel`). Third-party channels still stage the local Halyard proposal and
    notify first (invariant #5); only then is a supported channel forwarded to the bridge for review.
    The outcome stays `staged`. If the bridge call fails, the channel becomes a retryable skip and is
    retried on the next pass. The existing proposal is reused, so no second notification is sent.
  - `cloudflare_pages` accepts optional `production_branch`, passed as `--branch`. When it is
    omitted, the preview default `--branch <commit>` is kept.
- `steam` desktop deploy target (SteamPipe via `steamcmd +run_app_build`). It writes a sanitized
  `app_build_<app_id>.vdf` to a temp dir that is always removed afterwards, runs `steamcmd` through
  `runArgv`, and records `steam_app_id` / `steam_build_id`. Releases ship dark: `branch: default` is
  rejected, so only a human in Steamworks sets a build live. `halyard preflight` requires
  `STEAM_USERNAME` and `STEAM_CONFIG_VDF` (Steam Guard `config.vdf`) when desktop deploys to Steam.
- `netlify` web deploy target: `npx --yes netlify-cli deploy --prod --no-build --dir <outputDir>
  --site <site> --message <commit> --json` (no shell), config `{ target: netlify, site }`,
  `NETLIFY_AUTH_TOKEN` read from env only, with a preflight check for it and the token wired into
  the release workflow. `cloudflare_pages` is unchanged.
- Pinned JSON contract for `halyard status` rows (`tests/contracts/status-row.contract.json`)
  covering all 15 row fields with a realistic sample, guarded by `tests/status-contract.test.ts`
  (pinned SHA-256 + exact key-set and type assertions against `summarizeRelease` and CLI output)
  and `npm run contract:hash` (`scripts/contract-hash.ts`), which normalises CRLF/LF so Windows
  and CI print the identical digest. ([#9](https://github.com/adbarc92/halyard/issues/9))
- Post-quantum TLS documentation updates in `docs/PQC.md` and `docs/LAUNCH-READINESS.md`:
  reverse-proxy `X25519MLKEM768` recommendation for exposing the loopback-only web console
  (Step D) and deploy/toolchain CLI TLS audit (Step G).
- Negotiated TLS group reporting (PQC Step C, code half): `probeTlsEndpoint` / `isHybridPqcGroup`
  report the protocol, cipher and key-exchange group a server picks and whether it is a hybrid
  ML-KEM group; new `npm run smoke:tls` (`--url` or `--app`), and `npm run smoke:flags` output
  gains a `tls` field. The live-credential run remains for the owner.
- Auto-release after the first launch, off by default: an app's `release_policy` (stages, soak,
  health thresholds), a per-app first-launch record (`halyard first-launch record`), a `staged`
  release state, `halyard autorelease` (dark → staged → live behind health gates, automatic
  rollback on a failing gate), and an `auto_release` notice per step through the approval notifier.
  Nothing moves for an app without both the policy switched on and the first-launch record.
- The publish arm switch `HALYARD_PUBLISH_ARMED`: owned channels publish for real only when it is
  exactly `1`. **Behaviour change:** `HALYARD_LIVE_PUBLISH` or a resolvable `BLOG_PUBLISH_URL` /
  `EMAIL_SEND_URL` no longer arms `HttpPublisher` by itself; unarmed, announcements are written as
  local `FilePublisher` records. (Decision 0002.)
- `AudiencePublisher`: hands owned-channel announcements to an audience ingest service for review
  (`publishMode: "review"`, `generate: false`). Selected when both `AUDIENCE_INGEST_URL` and
  `AUDIENCE_INGEST_TOKEN` resolve; if either is unset, publisher selection is unchanged. The
  Idempotency-Key is built from the release id (or launch id) and channel, not the drafted title.
  A non-2xx response fails the channel as retryable and names only the status code. Announcements
  and `PublishContext` now carry the release id and the release's work items, falling back to the
  launch's. `smoke:lap` refuses to run when either variable is set.
  ([#11](https://github.com/adbarc92/halyard/issues/11))

- MIT `LICENSE`. ([#1](https://github.com/adbarc92/halyard/pull/1))
- This changelog.
- `halyard status` rows carry `commit_sha`, so a release can be traced back to the commit it was
  cut from without opening its record file.
- `halyard reconcile` prints the app slugs it discovered as `apps`. Before, an empty project
  reported only `scanned: 0` (a count of release records), which read as "discovered nothing".
- `tests/gate-fail-closed.test.ts`: plants a red build or test gate on every surface and through
  the CLI, and asserts the release ends `dead` and the deploy step never runs.
- A **Limits** section in the README, stating what a failed gate does and does not stop.
- `--apps-dir <dir>` on `reconcile`, `maintenance`, `triage`, `preflight` and `payments verify`,
  so a catalogue kept outside `apps/` (e.g. a git-ignored private one) can be acted on.
- An optional top-level `apps_dir` key in `halyard.config.yml`. The apps directory is
  `--apps-dir`, else `apps_dir`, else `apps`; `apps_dir` also sets the default `--app-config`
  path for `release run`, `launch create` and `flip`. `reconcile --app-config <path>` reconciles
  one app, as `release run` and `launch create` already could.
  ([#8](https://github.com/adbarc92/halyard/issues/8))
- `npm run smoke:lap` (a CI step): runs `launch create`, `release run`, `launch link`, `flip` and
  `reconcile` through the real CLI, offline, in a scratch folder, and checks one `--work-item` is in
  the release record, the launch record, the `status` row and the FilePublisher record. It refuses
  to run if any `HALYARD_LIVE_*`, `BLOG_PUBLISH_URL`, `EMAIL_SEND_URL`, `HALYARD_APPROVAL_WEBHOOK`
  or `ANTHROPIC_API_KEY` is set. ([#10](https://github.com/adbarc92/halyard/issues/10))
- A launch's work items are written into the file publisher's record (`work_items`, `launch_id`),
  so a published post traces back to the issue it announces. The HTTP publisher's request is unchanged.
- `--work-item <owner/repo#N>` (repeatable, optional alias after a space) on `release run` and
  `launch create`. A release stores the refs as `external_refs.work_items`, a launch as
  `work_items`; a re-run of `release run` appends new ones without duplicates, while rerunning
  `launch create` replaces the launch, work items included. `halyard status` rows gain
  `work_items` and `launch_id`. A launch file with `work_items` is rejected by an older halyard,
  because the launch schema is strict (an unknown field is an error); release records are not
  affected, since `external_refs` accepts extra fields.
  ([#7](https://github.com/adbarc92/halyard/issues/7))

### Fixed

- Hardened `netlify` deploy provider, preflight, and `apps_dir` / CLI flag handling:
  - Missing explicit `--apps-dir` or configured `apps_dir` now exits 2 naming the path (and degrades
    the web console with `ok: false`) instead of silently scanning zero apps; `halyard preflight`
    exits 1 when zero apps are found.
  - Relative `apps_dir` in `halyard.config.yml` now resolves consistently against the config file's
    directory in both the CLI (`resolveAppsDir`) and the web console, and whitespace-only `apps_dir`
    is rejected at config load.
  - `halyard flip --app-config <path>` now loads the config even without `--app`; mismatched `--app`
    and `--app-config` slugs exit 2 on `flip`, `release run`, and `launch create`.
  - Value flags across all CLI commands exit 2 before touching state when given without a value or
    as `""` (only `--force`, `--stuck`, and `--all` are booleans); `app init` no longer crashes if
    no `halyard.config.yml` exists yet during its informational readiness check.
  - `netlify` deploy isolates its child process environment via `runArgv(..., { replaceEnv: true })`
    so sibling vendor and npm auth secrets are never exposed to `npx netlify-cli`; validates `site`
    as a slug/UUID, escapes control characters in logs, tolerates braces in log lines when parsing
    `--json` output, validates extracted URLs (`https://`, `.netlify.app` host for `deploy_url` and
    fallback), and rejects whitespace-only secrets in preflight. Documented `netlify-cli` in
    `docs/PQC.md`.
- The web console honors the config's `apps_dir` (resolved against the config root, like
  `coordinator.state_dir`), where before it read `apps/` only. `app init` still scaffolds into
  `./apps` unless given `--apps-dir`. Covered by `web/tests/project-apps-dir.test.ts`.
- `halyard reconcile --app-config` and `halyard autorelease --app-config` with no value (at the
  end of argv, before another flag, or empty) now exit 2 naming `--app-config` before reading or
  writing any state. Covered by `tests/r19-apps-dir-followups.test.ts`.

- `scripts/commit-state.sh` now passes `--untracked-files=all` to `git status --porcelain` so
  files created inside brand-new `state/` subfolders are listed individually rather than as a
  directory entry (which caused `cp` without `-r` to fail and risked clobbering concurrent
  writers), and cleans up its temporary worktree on exit. Covered by `tests/commit-state.test.ts`.

- `halyard release run` no longer re-runs a release whose record is already `dead`. Before, a
  re-run judged only the current run's gates, so a now-passing build and test deployed while the
  record still said `dead`.

- `halyard release run` records the commit when it creates the record at `tagged`, not after
  deploy, so a release that dies at build or test still says which commit it was cut from. A
  re-run of the same version with a different `--commit` now exits 1 naming both SHAs and leaves
  the record unchanged; before, it silently overwrote the recorded commit. A short SHA agrees with
  a longer one it prefixes, and the record is upgraded to the longer one (a recorded `unknown` to
  the first SHA given), so two full SHAs that share a short prefix still conflict.
  ([#7](https://github.com/adbarc92/halyard/issues/7))

- Every CLI command now rejects a flag it does not accept: it prints the unknown flag and the
  accepted set to stderr and exits 2 before doing any work. Before, any `--key value` pair was
  parsed and silently ignored, so a mistyped flag was dropped without a trace. `--help` is not a
  flag either: `halyard <command> --help` now exits 2 and prints the accepted flags, where before
  `--help` was ignored and the command ran. ([#7](https://github.com/adbarc92/halyard/issues/7))

- Every CLI command now rejects a stray positional token after its subcommand (e.g. `halyard
  status stuck`, `halyard queue all`) the same way: it names the token and exits 2 before doing
  any work. Before, such tokens were ignored, so an unquoted `--work-item owner/repo#12 tt:abc`
  stored the ref without its alias. ([#7](https://github.com/adbarc92/halyard/issues/7))

- The CLI no longer exits 0 with no output when reached through `npm link`. The entrypoint guard
  now compares real paths, since the link path in `argv[1]` never matched the resolved module path.

- An unconfigured *optional* event source is now treated as **skipped**, not as an error, so a
  maintenance run no longer fails for a source the operator deliberately left unset.
  ([#2](https://github.com/adbarc92/halyard/pull/2))

## [0.1.0] — 2026-07-23

Initial public release.

### Added

- **Event-driven release coordinator** modelling a multi-platform launch (iOS, Android, web,
  desktop) as one durable state machine, rather than as a linear pipeline that cannot survive an
  hours-to-days store review.
- **Git-backed durable coordinator**, so state survives process restarts and is auditable as
  ordinary commits.
- **Event sources on one bus** — CI, store-review polling, the flag provider, and Sentry.
- **The flag flip as the real launch**, held as a deliberate human action:
  `halyard flip --flag <name> --state on`.
- **Reusable spine** — CLI, library, and CI workflows, built for a multi-app shop.
- **Fully offline defaults.** `npm run demo` walks a complete launch end-to-end in a temp
  directory with no accounts and no network.

[Unreleased]: https://github.com/adbarc92/halyard/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/adbarc92/halyard/releases/tag/v0.1.0
