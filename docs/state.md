<!-- graph:state -->
# State

What survives between sessions. Read at the start of a session, append at the end.

## Current

- Spine runs offline and green: 470 tests, 91 web tests, per [TEST-PLAN](TEST-PLAN.md) and [CODEBASE-DIGEST](CODEBASE-DIGEST.md), re-verified 2026-10-12.
- Web-console auth boundary was the in-flight work, not yet merged when the digest was written: [CODEBASE-DIGEST](CODEBASE-DIGEST.md).
- Live providers are exercised only in CI/production: [README](../README.md) Status.
- 2026-12-04 merges: unknown CLI flags exit 2 before any work (#17), work-item ids carried through release and launch (#18), the `apps_dir` config key and `reconcile --app-config` (#19), and a full-lap smoke of the work-item path in CI (#20). Test counts above were not re-run.
- Work graph on main since 2026-12-05 (#21, #22): [work-graph](work-graph.md). Changing `HALYARD_LIVE_PUBLISH` in `reconcile.yml` (node P-live-flag) waits on owner gate G-live29 (rulings shortlist #29); on main it is still hard-coded to `"1"`.

## Decisions

- The human flag flip, not store approval, is the launch; no model decides ship, promote, flip or post: [README](../README.md) Status.
- Windows Authenticode is built but ships disabled: [README](../README.md) Status.
- 2026-12-05: issue #11's AudiencePublisher may be built now, gated by the merge rule; the real ingest token and the owned-channel publish secrets (`BLOG_PUBLISH_URL`, `EMAIL_SEND_URL`) stay the owner's: [decision 0001](decisions/0001-audience-publisher-build-may-start.md). Work graph node G11 is done; G-pub stays an owner gate.
- 2026-12-05: the first launch runs operations from a private directory, not this repository; owned channels auto-publish only behind an explicit arm switch (to build in P-live-arm); the flag flips once the per-launch go/no-go passes. Adding the publish secrets, arming and flipping each wait for the owner's go: [decision 0002](decisions/0002-first-launch-private-ops-armed-publishing.md).
- 2026-12-05, proposed-applied under the owner's OK of the delegate rule: build #9 now; the console honours `apps_dir`; rehearse rollback on the file flag client first; keep the dead-record limit: [decision 0003](decisions/0003-delegated-rulings-applied-2026-12-05.md).
- 2026-12-06: after each app's first launch, done by hand, its later releases may go out automatically (staged rollout, health gates, automatic rollback, a notice per step); off by default and built on `feat/m-release`, awaiting the owner's merge, together with the publish arm switch `HALYARD_PUBLISH_ARMED`: [decision 0004](decisions/0004-auto-release-after-first-launch.md), [decision 0002](decisions/0002-first-launch-private-ops-armed-publishing.md).

## Dead ends

- Nothing recorded yet.

## Open

- Web-auth branch: green suite plus 7 manual auth checks, then merge: [TEST-PLAN](TEST-PLAN.md) exit criteria.
- Post-quantum migration: inventory and Node 24 hybrid TLS done; steps C–G open, three need the owner: [PQC](PQC.md).
- Rung 3 smoke per integration and live preflight before first launch: [TEST-PLAN](TEST-PLAN.md).
