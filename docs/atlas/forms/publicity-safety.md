---
form: publicity-safety
owner: alex
status: active
globs: ["src/halyard/publicity/select.ts", "src/halyard/publicity/channels.ts", "src/halyard/publicity/fanout.ts", "src/halyard/publicity/audience.ts", "src/halyard/config/secret-ref.ts", "scripts/smoke/lap.ts"]
level: E1
last-drill: never
---

## Purpose
Enforces the outward-publish and credential-isolation boundary (invariants #4 and #5): owned auto-publishing requires explicit arming, third-party channels only stage human proposals, Audience bridge holds posts in review mode without credential echoes, and offline smokes refuse live env vars.

## Interface
See map modules `publicity` and `config`.
Entry points: `makePublisher`, `channelAction`, `fanOutAnnouncement`, `AudiencePublisher`, `SecretRefSchema`.

## Invariants
I1: `makePublisher` returns `FilePublisher` whenever `HALYARD_PUBLISH_ARMED !== "1"` and Audience ingest credentials are incomplete, even when `HALYARD_LIVE_PUBLISH === "1"` or channel endpoint secrets resolve.
I2: `channelAction` returns `"stage"` or `"skip"` (never `"auto_publish"`) for every channel where `class !== "owned"`, `gate !== "auto"`, or `publish.type !== "http"`.
I3: `AudiencePublisher` always sends `publishMode: "review"`, `generate: false`, and `redirect: "error"`, rejects non-HTTPS non-loopback URLs, and never echoes credentials in thrown errors.
I4: `scripts/smoke/lap.ts` refuses to run when any `HALYARD_LIVE_*` var, `HALYARD_PUBLISH_ARMED`, or live publish/webhook/Audience credential env var is set.

## Hidden decisions
- `AudiencePublisher` bypasses `HALYARD_PUBLISH_ARMED` because the ingest endpoint holds every post in review mode and never posts directly (Decision 0001).
- Owned-channel HTTP publishing requires `HALYARD_PUBLISH_ARMED=1` separately from secret resolution so pasting `BLOG_PUBLISH_URL` or `EMAIL_SEND_URL` never silently arms scheduled cron publishing (Decision 0002).
- `reconcile.yml` reads `HALYARD_PUBLISH_ARMED`, `HALYARD_LIVE_PUBLISH`, and `HALYARD_LIVE_FLAGS` from repository variables (`vars.*`), never hard-coded `"1"` literals. <!-- UNVERIFIED -->

## Hazards
- Dropping the `HALYARD_PUBLISH_ARMED` guard in `makePublisher` passes tests that only set `HALYARD_LIVE_PUBLISH=1` and causes the 20-minute reconcile cron to publish live once an endpoint secret exists. <!-- UNVERIFIED -->
- Rethrowing raw `fetch()` or `Headers` errors in `AudiencePublisher.publish` can leak malformed URLs or Bearer tokens into CI logs. <!-- UNVERIFIED -->

## Gates
| ID | Guards | Mode |
|----|--------|------|
| publicity-safety.G1 | I1, I2, I3, I4 | shadow |

## Unenforced
None.

## Decisions
- [0001-publicity-safety](../decisions/0001-publicity-safety.md)
