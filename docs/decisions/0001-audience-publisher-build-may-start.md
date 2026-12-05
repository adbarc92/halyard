# The audience publisher (issue #11) may be built now; its merge rule is the gate

## Current state
Status: decided 2026-12-05; not yet implemented.
**Decision:** an agent may build the AudiencePublisher of issue #11 (graph node I11) without a separate go-ahead from the owner. The pull request goes through this repository's existing merge rule. What stays with the owner: creating the real `AUDIENCE_INGEST_TOKEN` and any other live credential, putting it where the coordinator runs, any production deploy, and any switch-on. That includes adding `BLOG_PUBLISH_URL` / `EMAIL_SEND_URL`, which would arm live publishing on the 20-minute reconcile cron (`src/halyard/publicity/select.ts:36-42`). Graph node G-pub stays an owner gate.
**Open questions:** carried to node I11 from the go-ahead gate, design questions that do not block the start (raised 2026-12-04):
- Which channels use the publisher? The publisher port is called only for owned auto-publish channels, while third-party channels stage a proposal.
- What is sent for a launch-wide announcement, or for a release with no work item?

## History
### 2026-12-04 — raised: issue #11 waits for the owner's go-ahead
- Who: agent (work-graph build) proposed gate node G11.
- What: issue #11 asks for a publisher that sends a bearer token and announcement text to another service. The graph held its build behind an owner gate as security-sensitive, with the question "Go ahead with issue #11 now? It handles a secret and sends announcement text to another service".
- Evidence: `docs/work-graph.json` node G11 and the hard dep from I11, as built on 2026-12-04.

### 2026-12-05 — decided: build security-sensitive work now, the merge rule is the gate
- Who: Alex Barclay (owner) decided, from options an agent offered.
- What: the owner's portfolio-wide rule on unattended work, 2026-12-05, covering security-sensitive builds. The question put to the owner: may agents build the security-sensitive build gates now, with each repo's existing merge rule as the gate (the owner's PR review where the repo requires it), while live credentials, secrets the owner creates, production deploys and switch-ons stay the owner's? The owner picked "Build now; merge rule gates (Recommended)". Applied here: G11 held only the start of building I11, so it is resolved. The real ingest token, wiring it into where operations run, and the publish-endpoint secrets (G-pub) stay owner work.
- Evidence: the owner's selected option, "Build now; merge rule gates (Recommended)". The other options offered are not recorded here. `docs/work-graph.json` nodes G11 (now done), I11, G-pub and LRWIRE.
