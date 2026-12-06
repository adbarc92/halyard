# Delegated rulings applied 2026-12-05

## Current state
Status: proposed-applied 2026-12-05. Each row is an agent's pick under the owner's OK of the delegate rule; the owner can reverse any row.
**Decision:**

| Graph node | Question | Option applied | Why it is low-stakes |
|---|---|---|---|
| I9 | Build issues #9 and #11 now, or keep them parked until a later portfolio milestone? (#7, #8 and #10 shipped on 2026-12-04.) | Build now | Offline work with cheap undo; #7, #8 and #10 already shipped (PRs #17-#20, merged 2026-12-04). #11's start was already ruled in decision 0001. |
| TPRB | Rehearse rollback against the file flag client or the real flag provider? | File flag client first | No outward effect; the rehearsal is repeated on the real provider at launch. `docs/TEST-PLAN.md` exit criteria. |
| R19 | Should the web console read the configured `apps_dir` like the CLI, or only say in CHANGELOG that it reads `./apps`? | Honour apps_dir | A local code change with a test, reviewed through the merge rule. PR #19 review notes, items 1-3. |
| RL2 | Commit dead release records from `release.yml` into this public repository's `state/`, or keep the README limit? | Keep documented limit | No change at all; README Limits documents it and no issue asks for the fix. Revisit where operations run privately (decision 0002). |
| EXT-aud | The receiving service carries `externalRef` on posts and accepts the ingest token. | None: no halyard question (moot) | Settled by the receiving service's own rulings (its PR #91 and the ingest-token work of its issue #86). The node stays `todo` until those merge. |

**Open questions:** none.

## History
### 2026-12-04 — raised: questions on the work graph
- Who: agent (work-graph build and gap patch) raised them as open entries on nodes I9, TPRB, R19, RL2 and EXT-aud.
- What: the questions in the table above, each with the options shown in its Option column and the alternative.
- Evidence: `docs/work-graph.json` as built 2026-12-04 (commit 3de9fc5) and patched (5b120f5).

### 2026-12-05 — decided: the delegate rule is OK'd
- Who: Alex Barclay (owner) gave a blanket instruction; the orchestrating agent session read it as OK'ing the delegate rule (agents apply the recommended option on low-stakes items, recorded as proposed-applied).
- What: after a summary listing the remaining questions, each with a recommended option, and the still-open delegate rule, the owner wrote: "Go with your recommendations. I'm stepping away for the evening. Work to completion". The quote is the owner's; that it covers each row is the session's reading. The owner did not see these items one by one in that session; they were on the rulings sheet.
- Evidence: the owner's quote above.

### 2026-12-05 — implemented: applied in the work graph
- Who: agent applied the recommended option for each row.
- What: I9 and R19 keep `todo` with the question resolved; TPRB keeps `todo` with the file flag client first; RL2 moved from the nodes to `omitted`; EXT-aud keeps `todo` with a note. Nothing was built.
- Evidence: `docs/work-graph.json`, updated the same day.
