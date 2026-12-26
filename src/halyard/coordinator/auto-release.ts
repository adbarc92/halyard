import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { indexAppsBySlug, type AppConfig, type ReleasePolicy } from "../config/app-config.schema.js";
import type { Proposal } from "../contracts/proposal.schema.js";
import type { Release } from "../contracts/release.schema.js";
import type { ReleaseState } from "../contracts/state.js";
import type { FlagClient } from "../flags/types.js";
import type { Notifier } from "../publicity/notify.js";
import { AUTO_RELEASE_ACTOR, readFirstLaunch, type FirstLaunchRecord } from "./first-launch.js";
import type { Backend } from "./ports.js";
import { proposeOnce } from "./proposals.js";
import { isDarkAtRest } from "./sources/flag-poll.js";
import { applyTransition } from "./state-machine.js";

/**
 * Auto-release (M-RELEASE): after an app's first launch, which the owner does by hand, its later
 * releases walk dark → `staged` → `live` on their own, behind health gates, and roll back on
 * their own when a gate fails. The owner is notified of every step through the approval-webhook
 * notifier.
 *
 * Three things must all hold before this moves anything:
 *   1. the app's `release_policy.auto_promote` is true (default false);
 *   2. the app has a first-launch record (`state/first-launch/<app>.json`);
 *   3. the release was tagged after that record, and has a flag no other live-able release shares.
 *
 * Gates are dumb thresholds (invariant #4): `evaluateHealth` is pure arithmetic, never a model.
 * An unknown reading (no data, too few sessions) holds — it never advances and never rolls back.
 *
 * Turning the policy off (or removing the first-launch record) freezes every rollout where it
 * is: nothing advances, and nothing rolls back automatically either.
 *
 * Rollback: from `staged` the store rollout is halted, the flag (still OFF) is left alone, and the
 * release is marked `dead`, so no later flip can take the failed build live. From `live` the flag is
 * flipped OFF — the design's rollback — the store rollout is halted, and the release is
 * `rolled_back`. Only a release whose flag is its own is managed: a launch flag shared across
 * surfaces stays with the human flip.
 */

// ---------------------------------------------------------------------------------------------
// Ports
// ---------------------------------------------------------------------------------------------

/** Drives the store-side (or traffic) staged rollout of a release's build. */
export interface RolloutDriver {
  setPercent(release: Release, percent: number): Promise<void>;
  halt(release: Release): Promise<void>;
}

/** One health reading for a release's build. */
export interface HealthReading {
  crash_free_users_pct: number;
  sessions: number;
}

/** Where health readings come from (Sentry, a store's vitals, …). `null` = no reading yet. */
export interface HealthSource {
  read(release: Release): Promise<HealthReading | null>;
}

export type HealthVerdict = { verdict: "pass" | "fail" | "unknown"; reason: string };

/** The health gate: a dumb boolean over thresholds (invariant #4). */
export function evaluateHealth(reading: HealthReading | null, health: ReleasePolicy["health"]): HealthVerdict {
  if (!reading) return { verdict: "unknown", reason: "no health reading yet" };
  // NaN compares false against every threshold, so without this it would fall through to "pass".
  if (!Number.isFinite(reading.sessions) || !Number.isFinite(reading.crash_free_users_pct)) {
    return { verdict: "unknown", reason: "health reading is not a number" };
  }
  if (reading.sessions < health.min_sessions) {
    return { verdict: "unknown", reason: `${reading.sessions} sessions < ${health.min_sessions} needed` };
  }
  if (reading.crash_free_users_pct < health.crash_free_users_pct_min) {
    return {
      verdict: "fail",
      reason: `crash-free users ${reading.crash_free_users_pct}% < ${health.crash_free_users_pct_min}%`,
    };
  }
  return {
    verdict: "pass",
    reason: `crash-free users ${reading.crash_free_users_pct}% >= ${health.crash_free_users_pct_min}%`,
  };
}

// ---------------------------------------------------------------------------------------------
// Offline adapters (the credential-free defaults)
// ---------------------------------------------------------------------------------------------

const HealthReadingSchema = z
  .object({ crash_free_users_pct: z.number().min(0).max(100), sessions: z.number().int().min(0) })
  .strict();

/**
 * Reads `state/health/<release_id>.json`. With no file the reading is unknown, so a rollout holds
 * (fail-closed): nothing advances without health data.
 */
export class FileHealthSource implements HealthSource {
  constructor(private readonly stateDir: string) {}

  async read(release: Release): Promise<HealthReading | null> {
    const p = join(this.stateDir, "health", `${release.release_id}.json`);
    if (!existsSync(p)) return null;
    return HealthReadingSchema.parse(JSON.parse(readFileSync(p, "utf8")));
  }
}

/**
 * Drives no store: the stage percent is kept only in the rollout record. Stands in until a live
 * driver exists per surface (Play staged rollout, App Store phased release, a download split).
 */
export class RecordOnlyRolloutDriver implements RolloutDriver {
  constructor(private readonly log: (m: string) => void = () => {}) {}
  async setPercent(release: Release, percent: number): Promise<void> {
    this.log(`[auto-release] ${release.release_id}: rollout ${percent}% (recorded only; no store driver)`);
  }
  async halt(release: Release): Promise<void> {
    this.log(`[auto-release] ${release.release_id}: rollout halted (recorded only; no store driver)`);
  }
}

// ---------------------------------------------------------------------------------------------
// Rollout record (state/rollouts/<release_id>.json)
// ---------------------------------------------------------------------------------------------

export const RolloutRecordSchema = z
  .object({
    release_id: z.string().min(1),
    app: z.string().min(1),
    status: z.enum(["active", "complete", "rolled_back"]),
    stage_index: z.number().int().min(0),
    percent: z.number().int().min(1).max(100),
    stage_started_at: z.string().datetime(),
    live_at: z.string().datetime().optional(),
    events: z.array(z.object({ at: z.string().datetime(), event: z.string().min(1), detail: z.string() }).strict()),
  })
  .strict();

export type RolloutRecord = z.infer<typeof RolloutRecordSchema>;

export function rolloutPath(stateDir: string, releaseId: string): string {
  return join(stateDir, "rollouts", `${releaseId}.json`);
}

export function readRollout(stateDir: string, releaseId: string): RolloutRecord | null {
  const p = rolloutPath(stateDir, releaseId);
  if (!existsSync(p)) return null;
  const record = RolloutRecordSchema.parse(JSON.parse(readFileSync(p, "utf8")));
  // Another release's record would supply its stage and soak clock, and writes would go back to
  // its file — so this release could skip straight to the flag flip.
  if (record.release_id !== releaseId) {
    throw new Error(`rollout record ${p} holds release_id "${record.release_id}", expected "${releaseId}"`);
  }
  return record;
}

function writeRollout(stateDir: string, record: RolloutRecord): void {
  const validated = RolloutRecordSchema.parse(record);
  const p = rolloutPath(stateDir, record.release_id);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(validated, null, 2) + "\n", "utf8");
}

// ---------------------------------------------------------------------------------------------
// The policy step
// ---------------------------------------------------------------------------------------------

export interface AutoReleaseDeps {
  backend: Backend;
  stateDir: string;
  apps: AppConfig[];
  flagClient: FlagClient;
  /** Per-app flag client (each app may use its own flag provider); falls back to `flagClient`. */
  flagClientFor?: (app: AppConfig) => FlagClient;
  rollout: RolloutDriver;
  health: HealthSource;
  notifier: Notifier;
  now: () => string;
  log?: (message: string) => void;
  /** Override release discovery (tests); defaults to the record store. */
  loadReleaseIds?: () => string[] | Promise<string[]>;
}

export type AutoReleaseAction = "staged" | "advanced" | "live" | "rolled_back" | "complete" | "hold";

export interface AutoReleaseReport {
  actions: Array<{ release_id: string; action: AutoReleaseAction; detail: string }>;
  skipped: Array<{ release_id: string; reason: string }>;
  errors: Array<{ release_id: string; message: string }>;
}

const minutesBetween = (from: string, to: string): number => (Date.parse(to) - Date.parse(from)) / 60_000;

/**
 * Per-pass memo, so each release step is O(1) lookups rather than a scan (and re-read) of the
 * whole store. Lives for exactly one `runAutoRelease` call.
 */
interface Pass {
  appsBySlug: ReadonlyMap<string, AppConfig>;
  /** app slug → its first-launch record (`null` = none), read at most once per pass. */
  firstLaunches: Map<string, FirstLaunchRecord | null>;
  /**
   * The shared-flag index: flag → ids of the non-dead records carrying it. Built once per pass —
   * from the discovery scan, or on first need when `loadReleaseIds` overrides discovery — and
   * kept in step with the pass's own writes (a rollback to `dead` drops its release).
   */
  nonDeadByFlag: Map<string, Set<string>> | null;
}

/**
 * One pass of the policy over every release: at most one step per release. Run it on a schedule
 * (after each reconcile); repeated passes over unchanged truth change nothing.
 */
export async function runAutoRelease(deps: AutoReleaseDeps): Promise<AutoReleaseReport> {
  const log = deps.log ?? (() => {});
  const report: AutoReleaseReport = { actions: [], skipped: [], errors: [] };
  const ids = await (deps.loadReleaseIds ?? (() => deps.backend.records.scanIds()))();
  const pass: Pass = { appsBySlug: indexAppsBySlug(deps.apps), firstLaunches: new Map(), nonDeadByFlag: null };

  // Without a discovery override, `ids` IS the store scan: read every record once, up front, and
  // let the same records drive both this loop and the shared-flag index.
  let preloaded: Map<string, Release | null> | null = null;
  if (!deps.loadReleaseIds) {
    preloaded = await readReleases(deps.backend, ids);
    pass.nonDeadByFlag = indexNonDeadByFlag(preloaded);
  }

  for (const id of ids) {
    const release = preloaded ? (preloaded.get(id) ?? null) : await deps.backend.records.read(id);
    if (!release) continue;
    try {
      const outcome = await stepRelease(release, deps, pass, log);
      if ("skip" in outcome) report.skipped.push({ release_id: id, reason: outcome.skip });
      else report.actions.push({ release_id: id, ...outcome });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      report.errors.push({ release_id: id, message });
      log(`[auto-release] ${id}: error — ${message}`);
    }
  }
  return report;
}

type StepOutcome = { skip: string } | { action: AutoReleaseAction; detail: string };

async function stepRelease(
  release: Release,
  deps: AutoReleaseDeps,
  pass: Pass,
  log: (m: string) => void,
): Promise<StepOutcome> {
  const app = pass.appsBySlug.get(release.app);
  if (!app) return { skip: "app not in scope" };
  const policy = app.release_policy;
  const flagClient = deps.flagClientFor ? deps.flagClientFor(app) : deps.flagClient;
  if (!policy?.auto_promote) return { skip: "release_policy.auto_promote is off" };

  const first = firstLaunchOf(release.app, deps, pass);
  if (!first) return { skip: "no first-launch record for this app" };
  if (release.release_id === first.release_id) return { skip: "this is the first launch (done by hand)" };
  const taggedAt = release.transitions[0]?.at;
  if (!taggedAt || Date.parse(taggedAt) <= Date.parse(first.recorded_at)) {
    return { skip: "tagged before the first launch was recorded" };
  }
  if (release.flag === null) return { skip: "release has no flag" };

  // The flag must be this release's alone. A launch flag shared with another surface's release
  // would make our flip ON take that sibling live without its own gates, and our rollback flip
  // OFF roll back a healthy sibling. Shared-flag launches stay with the human flip.
  if (await flagIsShared(release.release_id, release.flag, deps, pass)) {
    return { skip: "flag shared with another release; launch it by hand" };
  }

  let rollout = readRollout(deps.stateDir, release.release_id);
  const now = deps.now();

  // Start: a dark build at rest → first stage. The rollout record is written BEFORE the
  // transition, so a crash between the two resumes here instead of stranding the release.
  const resumable = rollout?.status === "active" && rollout.stage_index === 0 && !rollout.live_at;
  if (isDarkAtRest(release) && (!rollout || resumable)) {
    // A flag already ON means the flag poll takes this release live on the next reconcile; a
    // staged rollout would only race it.
    if ((await flagClient.getState(release.flag)) === "on") {
      return { skip: "flag already ON; the flag poll takes it live" };
    }
    const percent = policy.stages[0]!;
    await deps.rollout.setPercent(release, percent);
    if (!rollout) {
      writeRollout(deps.stateDir, {
        release_id: release.release_id,
        app: release.app,
        status: "active",
        stage_index: 0,
        percent,
        stage_started_at: now,
        events: [{ at: now, event: "staged", detail: `rollout started at ${percent}%` }],
      });
    }
    await transition(release, "staged", deps);
    await notify(deps, release, "staged", "resolved", `${release.release_id} staged at ${percent}%`,
      `Auto-release started a staged rollout of ${release.app} ${release.surface} ${release.version} at ${percent}% (flag still OFF).`);
    log(`[auto-release] ${release.release_id}: → staged (${percent}%)`);
    return { action: "staged", detail: `${percent}%` };
  }

  // Recovery: `staged` with no rollout record (a record lost after the transition). Rebuild it at
  // the first stage and restart the soak, rather than leave the release stranded.
  if (release.state === "staged" && !rollout) {
    const percent = policy.stages[0]!;
    await deps.rollout.setPercent(release, percent);
    rollout = {
      release_id: release.release_id,
      app: release.app,
      status: "active",
      stage_index: 0,
      percent,
      stage_started_at: now,
      events: [{ at: now, event: "recovered", detail: `rollout record rebuilt at ${percent}%` }],
    };
    writeRollout(deps.stateDir, rollout);
    log(`[auto-release] ${release.release_id}: rollout record rebuilt at ${percent}%`);
    return { action: "hold", detail: "rollout record rebuilt; soak restarted" };
  }

  if (!rollout || rollout.status !== "active") return { skip: "no active rollout" };
  if (release.state !== "staged" && release.state !== "live") return { skip: `state ${release.state} is not managed` };

  const gate = evaluateHealth(await deps.health.read(release), policy.health);

  if (gate.verdict === "fail") return rollBack(release, rollout, gate.reason, deps, pass, flagClient, log);
  if (gate.verdict === "unknown") {
    log(`[auto-release] ${release.release_id}: hold — ${gate.reason}`);
    return { action: "hold", detail: gate.reason };
  }

  const lastStage = policy.stages.length - 1;
  const soaked = minutesBetween(rollout.stage_started_at, now) >= policy.soak_minutes;

  // Healthy and soaked, with stages left: widen the rollout (staged, or live after an early flip).
  // Widening is keyed on the rollout's own percent, never the stage index: a stage list edited
  // mid-rollout (shortened or lengthened) must neither skip the store to the flip nor move it back.
  if (rollout.percent < 100) {
    if (!soaked) return { action: "hold", detail: `stage ${rollout.stage_index} soaking` };
    const found = policy.stages.findIndex((st) => st > rollout.percent);
    const nextIndex = found === -1 ? lastStage : found;
    const percent = policy.stages[nextIndex]!;
    await deps.rollout.setPercent(release, percent);
    writeRollout(deps.stateDir, {
      ...rollout,
      stage_index: nextIndex,
      percent,
      stage_started_at: now,
      events: [...rollout.events, { at: now, event: "advanced", detail: `${percent}% (${gate.reason})` }],
    });
    await notify(deps, release, `at${percent}`, "resolved", `${release.release_id} rollout at ${percent}%`,
      `Auto-release widened the rollout of ${release.app} ${release.surface} ${release.version} to ${percent}%: ${gate.reason}.`);
    log(`[auto-release] ${release.release_id}: rollout → ${percent}%`);
    return { action: "advanced", detail: `${percent}%` };
  }

  // Last stage, staged, healthy and soaked: flip the flag ON — the launch moment.
  if (release.state === "staged") {
    if (!soaked) return { action: "hold", detail: "last stage soaking" };
    await flagClient.setState(release.flag, true);
    await transition(release, "live", deps);
    writeRollout(deps.stateDir, {
      ...rollout,
      live_at: now,
      events: [...rollout.events, { at: now, event: "live", detail: `flag ${release.flag} ON (${gate.reason})` }],
    });
    await notify(deps, release, "live", "resolved", `${release.release_id} is live`,
      `Auto-release flipped ${release.flag} ON after the last stage passed: ${gate.reason}. Health is watched for ${policy.live_watch_minutes} minutes.`);
    log(`[auto-release] ${release.release_id}: → live`);
    return { action: "live", detail: release.flag };
  }

  // Live at 100%: watch health until the window closes, then hand the release back.
  const liveAt = rollout.live_at ?? [...release.transitions].reverse().find((t) => t.to === "live")?.at ?? now;
  if (minutesBetween(liveAt, now) < policy.live_watch_minutes) {
    return { action: "hold", detail: "live; watching health" };
  }
  writeRollout(deps.stateDir, {
    ...rollout,
    status: "complete",
    events: [...rollout.events, { at: now, event: "complete", detail: "watch window passed healthy" }],
  });
  log(`[auto-release] ${release.release_id}: rollout complete`);
  return { action: "complete", detail: "watch window passed" };
}

async function rollBack(
  release: Release,
  rollout: RolloutRecord,
  reason: string,
  deps: AutoReleaseDeps,
  pass: Pass,
  flagClient: FlagClient,
  log: (m: string) => void,
): Promise<StepOutcome> {
  const now = deps.now();
  const wasLive = release.state === "live";
  await deps.rollout.halt(release);
  // From live, flipping the flag OFF is the rollback → `rolled_back`. From staged the build never
  // went live and failed its gate, so it is marked `dead` (terminal): no later flip ON can take a
  // half-rolled-out failed build live. The flag is turned OFF whenever it is actually ON — read
  // from the provider, not inferred from the record — so a hand flip during `staged` (before the
  // next reconcile) is undone too.
  const flagOn = (await flagClient.getState(release.flag!)) === "on";
  if (wasLive || flagOn) await flagClient.setState(release.flag!, false);
  // Pick the end state from the freshest record: the flag poll may have projected `live` while we
  // were halting / flipping.
  const current = (await deps.backend.records.read(release.release_id)) ?? release;
  const to: ReleaseState = wasLive || current.state === "live" ? "rolled_back" : "dead";
  await transition(current, to, deps);
  // A dead record no longer holds its flag: later releases in this pass must see it gone, exactly
  // as a fresh read of the store would show them.
  if (to === "dead") pass.nonDeadByFlag?.get(release.flag!)?.delete(release.release_id);
  writeRollout(deps.stateDir, {
    ...rollout,
    status: "rolled_back",
    events: [...rollout.events, { at: now, event: "rolled_back", detail: reason }],
  });
  await notify(deps, release, "rolled_back", "open", `${release.release_id} rolled back`,
    `Auto-release rolled back ${release.app} ${release.surface} ${release.version} from ${release.state}: ${reason}. ` +
      (wasLive ? `Flag ${release.flag} is OFF; ` : flagOn ? `Flag ${release.flag} was ON and is now OFF; the build is marked dead; ` : "The build is marked dead; ") +
      "the store rollout is halted. Nothing further moves on its own for this release.");
  log(`[auto-release] ${release.release_id}: → ${to} (${reason})`);
  return { action: "rolled_back", detail: reason };
}

async function transition(release: Release, to: ReleaseState, deps: AutoReleaseDeps): Promise<void> {
  // Re-read: the in-memory snapshot predates the flag / rollout calls, and the flag poll may have
  // written a transition (and external refs) since. Never clobber it with a stale record.
  const current = (await deps.backend.records.read(release.release_id)) ?? release;
  const outcome = applyTransition(current, to, AUTO_RELEASE_ACTOR, deps.now);
  // Already there (e.g. the flag poll projected `live` between our flip and this write): fine.
  if (!outcome.applied && outcome.reason === "duplicate") return;
  if (!outcome.applied) throw new Error(`illegal transition ${release.state} → ${to}`);
  await deps.backend.records.write(outcome.release);
}

/** The app's first-launch record, read from disk at most once per pass. */
function firstLaunchOf(app: string, deps: AutoReleaseDeps, pass: Pass): FirstLaunchRecord | null {
  let first = pass.firstLaunches.get(app);
  if (first === undefined) {
    first = readFirstLaunch(deps.stateDir, app);
    pass.firstLaunches.set(app, first);
  }
  return first;
}

/** True when any other non-dead release record carries the same flag. */
async function flagIsShared(releaseId: string, flag: string, deps: AutoReleaseDeps, pass: Pass): Promise<boolean> {
  // Under a discovery override the index is built here, on first need, from one store scan. A
  // failed build is not memoized, so each later release retries it (and errors) on its own.
  const nonDeadByFlag = (pass.nonDeadByFlag ??= indexNonDeadByFlag(
    await readReleases(deps.backend, await deps.backend.records.scanIds()),
  ));
  const holders = nonDeadByFlag.get(flag);
  return holders !== undefined && holders.size > (holders.has(releaseId) ? 1 : 0);
}

/** Read each id once, in order, keyed by the id it was read under. */
async function readReleases(backend: Backend, ids: readonly string[]): Promise<Map<string, Release | null>> {
  const releases = new Map<string, Release | null>();
  for (const id of ids) releases.set(id, await backend.records.read(id));
  return releases;
}

/** flag → ids of the non-dead records carrying it. */
function indexNonDeadByFlag(releases: ReadonlyMap<string, Release | null>): Map<string, Set<string>> {
  const byFlag = new Map<string, Set<string>>();
  for (const [id, release] of releases) {
    if (!release || release.flag === null || release.state === "dead") continue;
    const holders = byFlag.get(release.flag);
    if (holders) holders.add(id);
    else byFlag.set(release.flag, new Set([id]));
  }
  return byFlag;
}

/** Notify through the approval-webhook notifier, once per (release, event). */
async function notify(
  deps: AutoReleaseDeps,
  release: Release,
  event: string,
  status: "open" | "resolved",
  title: string,
  body: string,
): Promise<void> {
  const proposal: Proposal = {
    proposal_id: `prop_autorel_${release.release_id}_${event}`,
    kind: "auto_release",
    app: release.app,
    release_id: release.release_id,
    launch_id: release.launch_id,
    ...(release.flag ? { flag: release.flag } : {}),
    surface: release.surface,
    title,
    body,
    status,
    created_at: deps.now(),
  };
  const { created } = await proposeOnce(deps.backend.proposals, proposal);
  if (created) await deps.notifier.notify(proposal);
}
