// src/halyard/orchestration/full-reconcile.ts
import type { OrgConfig } from "../config/org-config.schema.js";
import { indexAppsBySlug, type AppConfig } from "../config/app-config.schema.js";
import { enforceMultiApp, getEntitlement } from "../licensing/index.js";
import { makeFlagClient } from "../flags/select.js";
import { estimateCronIntervalMs, makeCronDuePredicate } from "../coordinator/schedule.js";
import { buildReconcileSources } from "../coordinator/sources/index.js";
import { reconcile, type ReconcileReport, type ReconcileSource } from "../coordinator/reconcile.js";
import type { Backend, RecordStore } from "../coordinator/ports.js";
import type { Release } from "../contracts/release.schema.js";
import { proposeFlagGraduations } from "../coordinator/graduation.js";
import { reconcileProposal } from "../coordinator/proposals.js";
import { makeDrafter, makePublisher, makeNotifier } from "../publicity/select.js";
import { readVoiceCanon } from "../publicity/voice-canon.js";
import { firePublicity } from "../publicity/trigger.js";
import type { Notifier } from "../publicity/notify.js";
import { runTriage } from "../agents/triage/triage-runner.js";
import { LiveSentryClient } from "../agents/triage/sentry-client.js";
import { RuleTriageClassifier } from "../agents/triage/rule-classifier.js";
import { AnthropicTriageClassifier } from "../agents/triage/anthropic-classifier.js";
import type { TriageClassifier } from "../agents/triage/types.js";
import { runRejectionResponses } from "../agents/rejection/rejection-runner.js";
import {
  TemplateRejectionDrafter,
  AnthropicRejectionDrafter,
  type RejectionDrafter,
} from "../agents/rejection/rejection-drafter.js";
import { tryResolveSecret } from "../secrets/resolve.js";

export interface FullReconcileReport {
  reconcile: ReconcileReport;
  graduationProposals: number;
  publicityFanouts: number;
  triageProposals: number;
  rejectionProposals: number;
}

/**
 * A per-pass, write-through cache over the release-record store. Multiple phases of a reconcile
 * pass (`reconcile`, graduation, publicity, triage, rejections) scan and read every record; behind
 * this each id reaches the backend once per pass.
 *
 * - `scanIds()` / `read(id)` memoize the in-flight promise, so concurrent callers coalesce onto
 *   one backend call instead of stampeding a cold id.
 * - `write(release)` hits the backend first and caches the record only once that lands, so a
 *   rejected write never poisons the cache. Writing an id the cached scan lacks drops the scan,
 *   so the next one lists it in the backend's own order.
 * - A failed scan or read is evicted, so the next caller retries it rather than replaying it.
 * - Reads and scans hand back private copies, keeping the backend's fresh-object-per-call
 *   contract: no phase can mutate a record (or id list) another phase sees.
 */
class CachedRecordStore implements RecordStore {
  private readonly reads = new Map<string, Promise<Release | null>>();
  private scan: Promise<string[]> | null = null;
  /** The ids of the resolved scan; `null` until one resolves. */
  private scanned: ReadonlySet<string> | null = null;

  constructor(private readonly inner: RecordStore) {}

  async scanIds(): Promise<string[]> {
    const ids = await (this.scan ??= this.loadScan());
    return [...ids];
  }

  async read(releaseId: string): Promise<Release | null> {
    const release = await (this.reads.get(releaseId) ?? this.loadRead(releaseId));
    return release && structuredClone(release);
  }

  async write(release: Release): Promise<void> {
    await this.inner.write(release);
    this.reads.set(release.release_id, Promise.resolve(structuredClone(release)));
    if (!this.scanned?.has(release.release_id)) {
      this.scan = null;
      this.scanned = null;
    }
  }

  /** Start the backend scan; the caller memoizes it. Settlement records the ids, or evicts a failure. */
  private loadScan(): Promise<string[]> {
    const pending = this.inner.scanIds();
    pending.then(
      (ids) => {
        if (this.scan === pending) this.scanned = new Set(ids);
      },
      () => {
        if (this.scan === pending) this.scan = null;
      },
    );
    return pending;
  }

  /** Start and memoize the backend read of one id, evicting it again if it fails. */
  private loadRead(releaseId: string): Promise<Release | null> {
    const pending = this.inner.read(releaseId);
    this.reads.set(releaseId, pending);
    pending.catch(() => {
      if (this.reads.get(releaseId) === pending) this.reads.delete(releaseId);
    });
    return pending;
  }
}

const recordCached = new WeakSet<Backend>();

/** `backend` with a per-pass record cache. Idempotent: a backend that already has one is returned as is. */
function withRecordCache(backend: Backend): Backend {
  if (recordCached.has(backend)) return backend;
  const cached: Backend = {
    records: new CachedRecordStore(backend.records),
    launches: backend.launches,
    proposals: backend.proposals,
    ledger: backend.ledger,
    canon: backend.canon,
  };
  recordCached.add(cached);
  return cached;
}

function chooseTriageClassifier(org: OrgConfig): TriageClassifier {
  const apiKey = tryResolveSecret(org.drafting.api_key_ref);
  return apiKey && getEntitlement().has("ai-agents")
    ? new AnthropicTriageClassifier(org.drafting.model, apiKey)
    : new RuleTriageClassifier();
}

/**
 * Run Sentry crash triage across apps — proposes only, never acts (invariant #2). Shared by the
 * full reconcile AND the out-of-band `triage` command, so both wire the Sentry client + classifier
 * identically. (Moved here from cli.ts; `org` retyped to `OrgConfig`.)
 */
export async function triageAllApps(opts: {
  org: OrgConfig;
  apps: AppConfig[];
  backend: Backend;
  notifier: Notifier;
  now: () => string;
  log: (m: string) => void;
}) {
  if (opts.apps.length === 0) return [];
  const classifier: TriageClassifier = chooseTriageClassifier(opts.org);
  const backend = withRecordCache(opts.backend);
  // First-wins per slug, matching `indexAppsBySlug` inside `runTriage`.
  const appsBySlug = indexAppsBySlug(opts.apps);

  // One O(N) scan + read pass groups live releases by app slug, then per-app triage runs
  // concurrently via `Promise.all` over each app's own slice (O(N) total reads/clones, never O(A x N)).
  const liveByApp = new Map<string, Map<string, Release>>();
  for (const id of await backend.records.scanIds()) {
    const release = await backend.records.read(id);
    if (!release || release.state !== "live" || !appsBySlug.has(release.app)) continue;
    let bucket = liveByApp.get(release.app);
    if (!bucket) {
      bucket = new Map();
      liveByApp.set(release.app, bucket);
    }
    bucket.set(id, release);
  }

  const triaged = await Promise.all(
    [...appsBySlug.values()].map((app) => {
      const bucket = liveByApp.get(app.app.slug);
      if (!bucket) return Promise.resolve([]);
      const sliceBackend: Backend = {
        ...backend,
        records: {
          scanIds: async () => [...bucket.keys()],
          read: async (id) => bucket.get(id) ?? null,
          write: (rel) => backend.records.write(rel),
        },
      };
      return runTriage({
        backend: sliceBackend,
        apps: [app],
        sentryClient: new LiveSentryClient(app.triage.sentry.org, tryResolveSecret(app.triage.sentry.project_ref) ?? ""),
        classifier,
        notifier: opts.notifier,
        now: opts.now,
        log: opts.log,
      });
    }),
  );
  return triaged.flat();
}

function chooseRejectionDrafter(org: OrgConfig): RejectionDrafter {
  const apiKey = tryResolveSecret(org.drafting.api_key_ref);
  return apiKey && getEntitlement().has("ai-agents")
    ? new AnthropicRejectionDrafter(org.drafting.model, apiKey)
    : new TemplateRejectionDrafter();
}

/** The alert for one failing poller: per app + source, or per source when it serves every app. */
function coordinatorAlertId(source: string, app?: string): string {
  return app === undefined ? `prop_coord_${source}` : `prop_coord_${app}_${source}`;
}

/**
 * The alert ids `sources` speak for. Includes the app-less id older versions raised for a per-app
 * poller, so such an alert closes at the next poll, when the per-app alerts take over from it.
 */
function alertIdsOf(sources: readonly ReconcileSource[]): Set<string> {
  return new Set(sources.flatMap((s) => [coordinatorAlertId(s.name, s.app), coordinatorAlertId(s.name)]));
}

/**
 * The complete reconcile cycle, shared by the CLI `reconcile` and the web console. Composes the
 * existing engine + sources + agents + publicity; the publisher is config-selected (`makePublisher`)
 * so an offline `FilePublisher` never fires where an `HttpPublisher` is configured (invariant #5).
 * Multi-app Pro-gated. Caller owns backend construction (and any fetch seam); never builds one here.
 */
export async function runFullReconcile(opts: {
  org: OrgConfig;
  apps: AppConfig[];
  backend: Backend;
  stateDir: string;
  canonDir: string;
  now: () => string;
  log?: (message: string) => void;
}): Promise<FullReconcileReport> {
  const { org, apps, stateDir, canonDir, now } = opts;
  const log = opts.log ?? (() => {});
  // One record cache for the whole pass: every phase below scans and reads every record.
  const backend = withRecordCache(opts.backend);

  enforceMultiApp(apps.length, getEntitlement()); // throws "… Pro feature …" for >1 app unlicensed

  const flagClient = makeFlagClient(apps, stateDir, now);

  // One clock snapshot drives the sweep instant (deterministic with an injected `now`).
  const sweepInstant = new Date(now());
  const sweepWindowMs = estimateCronIntervalMs(org.coordinator.reconcile_cron, sweepInstant);
  const isReviewPollDue = makeCronDuePredicate(sweepInstant, sweepWindowMs);
  const sources = buildReconcileSources(org, apps, { flagClient, isReviewPollDue });
  // The alerts this sweep can speak for, against those any sweep could: a poller left out by its own
  // schedule is in the second set only.
  const polledAlerts = alertIdsOf(sources);
  const configuredAlerts = alertIdsOf(buildReconcileSources(org, apps, { flagClient }));
  const notPolledThisSweep = (alertId: string) => configuredAlerts.has(alertId) && !polledAlerts.has(alertId);

  const report = await reconcile({ backend, sources, now, log });

  const thresholdDaysByApp = Object.fromEntries(apps.map((a) => [a.app.slug, a.flags.graduate_after_days]));
  const launchFlagPrefixByApp = Object.fromEntries(apps.map((a) => [a.app.slug, a.flags.naming.split("{")[0] ?? a.flags.naming]));
  const graduations = await proposeFlagGraduations({ backend, now, thresholdDaysByApp, launchFlagPrefixByApp, log });

  // Publicity — build the notifier ONCE and reuse it for triage + the coordinator-error loop.
  const drafter = makeDrafter(org);
  const publisher = makePublisher(org, stateDir, now);
  const notifier = makeNotifier(org, stateDir, now);
  const voiceCanon = readVoiceCanon(canonDir);
  const fanout = await firePublicity({ org, apps, drafter, publisher, notifier, voiceCanon, backend, now, log });

  const triaged = await triageAllApps({ org, apps, backend, notifier, now, log });
  const rejectionDrafter = chooseRejectionDrafter(org);
  const rejections = await runRejectionResponses({ backend, drafter: rejectionDrafter, notifier, now, log });

  // Surface a persistently-failing poller to the approval queue, and auto-resolve recovered ones.
  // One alert per app + source, so each app's poller fails and recovers on its own schedule.
  const erroredAlerts = new Set(report.errors.map((e) => coordinatorAlertId(e.source, e.app)));
  for (const id of erroredAlerts) {
    const affected = report.errors.filter((e) => coordinatorAlertId(e.source, e.app) === id);
    const { source, app } = affected[0]!;
    const forApp = app === undefined ? "" : ` for ${app}`;
    const r = await reconcileProposal(backend.proposals, id, true, () => ({
      proposal_id: id,
      kind: "coordinator_error" as const,
      app: app ?? "_coordinator",
      severity: "high" as const,
      title: `reconcile source '${source}' is failing${forApp}`,
      body:
        `The '${source}' poller${forApp} errored this pass:\n` +
        affected.map((e) => `- ${e.release_id}: ${e.message}`).join("\n") +
        `\nFix the source (often expired credentials); this alert resolves itself when it recovers.`,
      status: "open" as const,
      created_at: now(),
    }));
    if (r.action === "opened" && r.proposal) await notifier.notify(r.proposal);
  }
  const slugs = new Set(["_coordinator", ...apps.map((a) => a.app.slug)]);
  for (const p of await backend.proposals.list()) {
    // `apps` may be a subset (`--apps <slug>`): this pass knows nothing about any other app's poller.
    if (p.kind === "coordinator_error" && p.status === "open" && slugs.has(p.app)) {
      // A poller skipped by its schedule did not error, but it did not recover either. Resolving
      // here would close the alert between polls and re-notify on the next one, indefinitely.
      if (!erroredAlerts.has(p.proposal_id) && !notPolledThisSweep(p.proposal_id)) {
        await backend.proposals.write({ ...p, status: "resolved" });
      }
    }
  }

  return {
    reconcile: report,
    graduationProposals: graduations.length,
    publicityFanouts: fanout.length,
    triageProposals: triaged.length,
    rejectionProposals: rejections.length,
  };
}
