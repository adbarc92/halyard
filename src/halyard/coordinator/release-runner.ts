import type { AppConfig } from "../config/app-config.schema.js";
import type { Surface } from "../config/primitives.js";
import type { Release } from "../contracts/release.schema.js";
import { getAdapter } from "../surfaces/index.js";
import type { CommandRunner, ReleaseContext } from "../surfaces/types.js";
import { buildGate, testGate } from "./gates.js";
import { appendTransition, newRelease } from "./record-store.js";
import type { Backend } from "./ports.js";
import { applyTransition, isTerminal } from "./state-machine.js";
import { collectChangelog } from "./changelog.js";
import { mergeWorkItems } from "../contracts/work-item.js";

/**
 * The release runner is the spine the workflow invokes (M1). It is surface-agnostic:
 * it drives the common adapter interface and lets the deterministic gates decide each
 * transition. Every step is written to disk and is idempotent on the dedup key, so a
 * re-run (CI retry, replay) converges rather than duplicating.
 *
 * For web the happy path is tagged → built → tested → uploaded, where `uploaded` is a
 * deployed preview awaiting the promote/flag-flip (M4). A failed build/test ends at
 * `dead` and never deploys — in that run or any re-run of the same release.
 */

export interface RunReleaseInput {
  app: AppConfig;
  surface: Surface;
  version: string;
  commit: string;
  backend: Backend;
  workdir: string;
  runner: CommandRunner;
  now: () => string;
  log?: (message: string) => void;
  /** Work items (`owner/repo#N [alias]`) this release ships; appended to the record, deduplicated. */
  workItems?: readonly string[];
}

/** Placeholder the CLI passes when no `--commit` was given. Not a SHA, so it never conflicts. */
const UNKNOWN_COMMIT = "unknown";

/** A re-run of a version named a different commit than the one on its record. */
export class CommitMismatchError extends Error {
  constructor(
    readonly releaseId: string,
    readonly recordedCommit: string,
    readonly requestedCommit: string,
  ) {
    super(
      `${releaseId} was cut from commit ${recordedCommit}; refusing to re-run it from commit ` +
        `${requestedCommit} (the record is unchanged — cut a new version for a new commit)`,
    );
    this.name = "CommitMismatchError";
  }
}

/**
 * Whether a re-run's commit agrees with the recorded one. An unknown commit on either side
 * doesn't conflict, and a short SHA agrees with a longer SHA it is a prefix of. Because the
 * record is upgraded to the longer SHA (see pinnedCommit), two different full SHAs that share a
 * short prefix still conflict once either has been recorded.
 */
function sameCommit(recorded: string, requested: string): boolean {
  if (recorded === UNKNOWN_COMMIT || requested === UNKNOWN_COMMIT) return true;
  const a = recorded.toLowerCase();
  const b = requested.toLowerCase();
  return a.startsWith(b) || b.startsWith(a);
}

/**
 * The commit to keep on the record after a run that passed sameCommit: whichever of the two
 * says more. A known SHA replaces `unknown`, and a longer SHA replaces a short one it extends.
 */
function pinnedCommit(recorded: string | undefined, requested: string): string {
  if (recorded === undefined || recorded === UNKNOWN_COMMIT) return requested;
  if (requested === UNKNOWN_COMMIT) return recorded;
  return requested.length > recorded.length ? requested : recorded;
}

/**
 * The record with its commit and work items filled in: the commit is set if the record has none
 * (or only `unknown`) and upgraded when the run names a longer SHA it agrees with, and new work
 * items are appended without duplicates. Returns the same object when nothing changed, so the
 * caller can skip a write.
 */
function withIdentityRefs(release: Release, commit: string, workItems: readonly string[]): Release {
  const refs = release.external_refs;
  const recorded = refs.commit_sha;
  const commitSha = pinnedCommit(recorded, commit);
  const current = refs.work_items ?? [];
  const merged = mergeWorkItems(current, workItems);
  if (commitSha === recorded && merged.length === current.length) return release;
  return {
    ...release,
    external_refs: { ...refs, commit_sha: commitSha, ...(merged.length > 0 ? { work_items: merged } : {}) },
  };
}

export function releaseIdFor(slug: string, surface: Surface, version: string): string {
  return `rel_${slug}_${surface}_${version}`;
}

/**
 * A release *run* succeeded if it advanced to a deployed-or-beyond state. A build/test
 * failure (`dead`) or a deploy failure (stuck at `tested`, never claiming `uploaded`) is
 * NOT a success — the CLI maps this to its exit code so a failed deploy turns the job red
 * instead of showing a misleading green check (no reconcile source re-runs a deploy).
 */
const DEPLOYED_OR_BEYOND: ReadonlySet<Release["state"]> = new Set([
  "uploaded",
  "in_review",
  "shipped_dark",
  "staged",
  "live",
  "rolled_back",
]);
export function releaseSucceeded(state: Release["state"]): boolean {
  return DEPLOYED_OR_BEYOND.has(state);
}

export async function runRelease(input: RunReleaseInput): Promise<Release> {
  const log = input.log ?? (() => {});
  const slug = input.app.app.slug;
  const releaseId = releaseIdFor(slug, input.surface, input.version);

  const persist = async (release: Release): Promise<Release> => {
    await input.backend.records.write(release);
    return release;
  };

  // Load an existing record (replay-safe) or create a fresh one at `tagged`.
  const existing = await input.backend.records.read(releaseId);

  // A version is cut from one commit. A re-run naming a different commit is refused before
  // anything is written, so the record keeps the commit it was created with.
  const recordedCommit = existing?.external_refs.commit_sha;
  if (recordedCommit !== undefined && !sameCommit(recordedCommit, input.commit)) {
    throw new CommitMismatchError(releaseId, recordedCommit, input.commit);
  }

  // The commit and the work items go on the record when it is first created, so a release
  // that dies at build or test still carries both. A re-run appends any new work item.
  const created = existing ?? newRelease({ releaseId, app: slug, surface: input.surface, version: input.version });
  let release = withIdentityRefs(created, input.commit, input.workItems ?? []);
  if (existing && release !== existing) release = await persist(release);

  // `dead` is terminal: a release a gate already killed is never re-run. Without this the
  // gates below would judge only *this* run, and a now-green build+test would deploy while
  // the record (which cannot leave `dead`) still said dead. Cut a new version instead.
  if (isTerminal(release.state)) {
    log(`[${releaseId}] DEAD — already terminal; not re-running (cut a new version)`);
    return release;
  }

  // Populate the changelog from Conventional Commits since the last tag (best-effort;
  // only on a fresh record, so a re-run doesn't rewrite it).
  if (release.changelog.length === 0) {
    try {
      const changelog = await collectChangelog({
        runner: input.runner,
        workdir: input.workdir,
        app: slug,
        surface: input.surface,
        version: input.version,
        tagPattern: input.app.version_scheme.tag_pattern,
      });
      if (changelog.length > 0) release = { ...release, changelog };
    } catch {
      // Changelog is informational — never fail a release over it.
    }
  }

  // Genesis: record the initial `tagged` only on a fresh record — there is no `→ tagged`
  // edge, so this is the one transition appended directly rather than via applyTransition.
  if (release.transitions.length === 0) {
    release = await persist(appendTransition(release, "tagged", "ci", input.now));
  }
  log(`[${releaseId}] tagged @ ${input.commit}`);

  // Advance through the legal edge, persisting only on a real move. On a re-run, a
  // backward target (re-applying built/tested from uploaded) is illegal → a no-op, so the
  // whole runner is idempotent without re-recording past steps.
  const advance = async (to: Release["state"]): Promise<void> => {
    const outcome = applyTransition(release, to, "ci", input.now);
    if (outcome.applied) release = await persist(outcome.release);
  };

  const adapter = getAdapter(input.surface);
  const ctx: ReleaseContext = {
    app: input.app,
    surface: input.surface,
    releaseId,
    version: input.version,
    commit: input.commit,
    workdir: input.workdir,
    runner: input.runner,
    log,
  };

  // Build → buildGate.
  const build = await adapter.build(ctx);
  const buildDecision = buildGate(build.ok);
  await advance(buildDecision.to);
  if (!buildDecision.pass) {
    log(`[${releaseId}] DEAD — ${buildDecision.reason}`);
    return release;
  }

  // Test → deterministic testGate.
  const test = await adapter.test(ctx);
  const testDecision = testGate(test);
  await advance(testDecision.to);
  if (!testDecision.pass) {
    log(`[${releaseId}] DEAD — ${testDecision.reason}`);
    return release; // gate failed: never deploy
  }

  // Deploy → record the preview and land at `uploaded`.
  const deploy = await adapter.deploy(ctx, build);
  release = {
    ...release,
    external_refs: {
      ...release.external_refs,
      preview_url: deploy.previewUrl,
      deploy_target: String(deploy.details.target ?? ""),
      ...(deploy.externalRefs ?? {}),
    },
  };
  if (!deploy.ok) {
    // Deploy failed after a green build+test. Persist the refs we have and stop before
    // claiming `uploaded`; the coordinator (M2) will retry on the next reconcile.
    await persist(release);
    log(`[${releaseId}] deploy failed; left at ${release.state}`);
    return release;
  }
  await advance("uploaded");
  log(`[${releaseId}] uploaded — preview ${deploy.previewUrl}`);
  return release;
}
