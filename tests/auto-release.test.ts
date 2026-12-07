import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { loadAppConfig, loadOrgConfig, validateAppConfig } from "../src/halyard/config/loader.js";
import type { AppConfig } from "../src/halyard/config/app-config.schema.js";
import type { Proposal } from "../src/halyard/contracts/proposal.schema.js";
import type { Release } from "../src/halyard/contracts/release.schema.js";
import {
  evaluateHealth,
  readRollout,
  runAutoRelease,
  type HealthReading,
  type HealthSource,
  type RolloutDriver,
} from "../src/halyard/coordinator/auto-release.js";
import { readFirstLaunch, recordFirstLaunch } from "../src/halyard/coordinator/first-launch.js";
import { makeGitBackend } from "../src/halyard/coordinator/git-backend.js";
import { bindReleaseToLaunch, linkRelease, newLaunch, writeLaunch } from "../src/halyard/coordinator/launch-store.js";
import { reconcile, type ReconcileSource } from "../src/halyard/coordinator/reconcile.js";
import { appendTransition, newRelease, readRelease, writeRelease } from "../src/halyard/coordinator/record-store.js";
import { flagPollSource } from "../src/halyard/coordinator/sources/flag-poll.js";
import { FlagFileClient } from "../src/halyard/flags/file-client.js";
import type { Notifier } from "../src/halyard/publicity/notify.js";
import { FilePublisher } from "../src/halyard/publicity/publishers.js";
import { makeNotifier, makePublisher } from "../src/halyard/publicity/select.js";
import { TemplateDrafter } from "../src/halyard/publicity/template-drafter.js";
import { firePublicity } from "../src/halyard/publicity/trigger.js";
import { envSecretStore, setSecretStore } from "../src/halyard/secrets/resolve.js";

/**
 * M-RELEASE on fakes: after the owner's hand-done first launch, a fixture app's second release
 * walks dark → staged → live unattended; a failing health gate rolls it back; with no
 * first-launch record (or the policy off) nothing moves; with the arm switch off nothing publishes.
 * Fully offline: temp state dir, file flag client, fake store driver, fake health, fake webhook.
 */

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const APP = "aurora"; // the repository's generic reference fixture

let stateDir: string;
let backend: ReturnType<typeof makeGitBackend>;
let clockMs: number;
const now = () => new Date(clockMs).toISOString();
const advance = (minutes: number) => {
  clockMs += minutes * 60_000;
};

class FakeDriver implements RolloutDriver {
  readonly calls: string[] = [];
  async setPercent(release: Release, percent: number) {
    this.calls.push(`${release.release_id}:${percent}`);
  }
  async halt(release: Release) {
    this.calls.push(`${release.release_id}:halt`);
  }
}

class FakeHealth implements HealthSource {
  reading: HealthReading | null = { crash_free_users_pct: 99.9, sessions: 5000 };
  async read() {
    return this.reading;
  }
}

class CapturingNotifier implements Notifier {
  readonly sent: Proposal[] = [];
  async notify(p: Proposal) {
    this.sent.push(p);
  }
}

function appWithPolicy(policy: Record<string, unknown> | null): AppConfig {
  const base = loadAppConfig(join(ROOT, "apps", APP, "app.yml"));
  const { release_policy: _omit, ...rest } = base;
  return validateAppConfig(policy ? { ...rest, release_policy: policy } : rest);
}

const POLICY = { auto_promote: true, stages: [10, 50, 100], soak_minutes: 60, live_watch_minutes: 240 };

/** A store-review fake: approves anything `uploaded` (stands in for the ASC/Play poll). */
const fakeStoreReview: ReconcileSource = {
  name: "fake-store-review",
  appliesTo: (r) => r.state === "uploaded" && r.surface === "ios",
  poll: async () => [{ to: "shipped_dark", by: "fake-store-review", externalRefs: { review_status: "approved" } }],
};

/** Tag a release bound to its own launch and push it through CI to `uploaded`. */
function tagRelease(version: string, feature: string): string {
  const flag = `launch.${APP}.${feature}`;
  let launch = newLaunch({
    app: APP, feature, title: `Feature ${feature}`, narrativeSeed: "a generic fixture feature",
    announcePolicy: "per_surface", tier: "standard", flag, createdBy: "owner", createdAt: now(),
  });
  const id = `rel_${APP}_ios_${version}`;
  launch = linkRelease(launch, id);
  writeLaunch(stateDir, launch);
  let r = newRelease({ releaseId: id, app: APP, surface: "ios", version });
  r = bindReleaseToLaunch(r, launch);
  for (const to of ["tagged", "built", "tested", "uploaded"] as const) r = appendTransition(r, to, "ci", now);
  writeRelease(stateDir, r);
  return id;
}

let flags: FlagFileClient;
let driver: FakeDriver;
let health: FakeHealth;
let notifier: CapturingNotifier;

async function reconcileOnce() {
  return reconcile({ backend, sources: [fakeStoreReview, flagPollSource(flags)], now });
}

async function autoRelease(apps: AppConfig[]) {
  return runAutoRelease({ backend, stateDir, apps, flagClient: flags, rollout: driver, health, notifier, now });
}

/** The owner's first launch, by hand: release, store approval, a human flip, then the record. */
async function firstLaunchByHand(): Promise<string> {
  const id = tagRelease("1.0.0", "first");
  await reconcileOnce(); // → shipped_dark
  await flags.setState(`launch.${APP}.first`, true); // the human flip
  await reconcileOnce(); // → live (flag-poll)
  advance(1);
  recordFirstLaunch({ stateDir, app: APP, release: readRelease(stateDir, id), by: "owner", now });
  advance(1);
  return id;
}

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "halyard-autorel-"));
  backend = makeGitBackend({ stateDir });
  clockMs = Date.parse("2027-01-04T09:00:00.000Z");
  flags = new FlagFileClient(stateDir, now);
  driver = new FakeDriver();
  health = new FakeHealth();
  notifier = new CapturingNotifier();
});
afterEach(() => {
  rmSync(stateDir, { recursive: true, force: true });
  setSecretStore(envSecretStore);
  vi.unstubAllGlobals();
  delete process.env.HALYARD_LIVE_PUBLISH;
  delete process.env.HALYARD_PUBLISH_ARMED;
});

describe("auto-release: the second release walks to live unattended", () => {
  it("dark → staged 10% → 50% → 100% → live → complete, one notification per step", async () => {
    const apps = [appWithPolicy(POLICY)];
    const first = await firstLaunchByHand();
    const second = tagRelease("1.1.0", "second");

    // Unattended loop: the cron's reconcile, then the policy, an hour apart.
    for (let i = 0; i < 8; i++) {
      await reconcileOnce();
      await autoRelease(apps);
      advance(61);
    }

    const rec = readRelease(stateDir, second)!;
    expect(rec.state).toBe("live");
    expect(rec.transitions.map((t) => `${t.to}:${t.by}`)).toEqual([
      "tagged:ci", "built:ci", "tested:ci", "uploaded:ci",
      "shipped_dark:fake-store-review", "staged:auto-release", "live:auto-release",
    ]);
    expect(await flags.getState(`launch.${APP}.second`)).toBe("on");
    expect(driver.calls).toEqual([`${second}:10`, `${second}:50`, `${second}:100`]);
    expect(readRollout(stateDir, second)!.status).toBe("complete"); // watch window (240 min) passed
    expect(notifier.sent.map((p) => p.title)).toEqual([
      `${second} staged at 10%`, `${second} rollout at 50%`, `${second} rollout at 100%`, `${second} is live`,
    ]);
    expect(notifier.sent.every((p) => p.kind === "auto_release" && p.status === "resolved")).toBe(true);

    // The hand-launched first release is never touched by the policy.
    expect(readRelease(stateDir, first)!.transitions.every((t) => t.by !== "auto-release")).toBe(true);
  });

  it("is idempotent: passes with no time elapsed change nothing", async () => {
    const apps = [appWithPolicy(POLICY)];
    await firstLaunchByHand();
    const second = tagRelease("1.1.0", "second");
    await reconcileOnce();
    await autoRelease(apps); // → staged
    const snapshot = JSON.stringify(readRelease(stateDir, second));
    for (let i = 0; i < 3; i++) await autoRelease(apps);
    expect(JSON.stringify(readRelease(stateDir, second))).toBe(snapshot);
    expect(driver.calls).toHaveLength(1);
    expect(notifier.sent).toHaveLength(1);
  });
});

describe("auto-release: a failing health gate rolls back", () => {
  it("while staged: halts the store rollout, leaves the flag OFF, marks the build dead, opens a notice", async () => {
    const apps = [appWithPolicy(POLICY)];
    await firstLaunchByHand();
    const second = tagRelease("1.1.0", "second");
    await reconcileOnce();
    await autoRelease(apps); // → staged 10%
    advance(61);

    health.reading = { crash_free_users_pct: 97.0, sessions: 5000 }; // below 99.5
    const report = await autoRelease(apps);

    expect(report.actions).toMatchObject([{ release_id: second, action: "rolled_back" }]);
    const rec = readRelease(stateDir, second)!;
    expect(rec.state).toBe("dead"); // a failed build that never went live is not re-flippable
    expect(rec.transitions.at(-1)).toMatchObject({ to: "dead", by: "auto-release" });
    expect(await flags.getState(`launch.${APP}.second`)).not.toBe("on"); // never flipped
    expect(driver.calls).toEqual([`${second}:10`, `${second}:halt`]);
    const notice = notifier.sent.at(-1)!;
    expect(notice).toMatchObject({ kind: "auto_release", status: "open" });
    expect(notice.body).toContain("97%");

    // Nothing further moves on its own, even once health recovers.
    health.reading = { crash_free_users_pct: 99.9, sessions: 5000 };
    advance(120);
    await reconcileOnce();
    await autoRelease(apps);
    expect(readRelease(stateDir, second)!.state).toBe("dead");
    // Even a human flip ON cannot take it live now.
    await flags.setState(`launch.${APP}.second`, true);
    await reconcileOnce();
    expect(readRelease(stateDir, second)!.state).toBe("dead");
  });

  it("while staged with the flag hand-flipped ON: rollback turns the flag OFF (real state, not the record)", async () => {
    const apps = [appWithPolicy(POLICY)];
    await firstLaunchByHand();
    const second = tagRelease("1.1.0", "second");
    await reconcileOnce();
    await autoRelease(apps); // → staged 10%
    advance(61);
    await flags.setState(`launch.${APP}.second`, true); // a human flip before the next reconcile
    health.reading = { crash_free_users_pct: 97.0, sessions: 5000 };
    await autoRelease(apps);
    expect(await flags.getState(`launch.${APP}.second`)).toBe("off");
    expect(readRelease(stateDir, second)!.state).toBe("dead");
  });

  it("a stage list shortened mid-rollout still advances the store to 100% before the flag flips", async () => {
    const first = await firstLaunchByHand();
    expect(first).toBeTruthy();
    const second = tagRelease("1.1.0", "second");
    await reconcileOnce();
    await autoRelease([appWithPolicy(POLICY)]); // staged 10%
    advance(61);
    await autoRelease([appWithPolicy(POLICY)]); // stage 1: 50%
    expect(readRollout(stateDir, second)!.percent).toBe(50);
    advance(61);
    const short = [appWithPolicy({ ...POLICY, stages: [10, 100] })]; // index 1 is now the last
    const r1 = await autoRelease(short);
    expect(r1.actions).toMatchObject([{ action: "advanced", detail: "100%" }]);
    expect(driver.calls.at(-1)).toBe(`${second}:100`);
    expect(readRelease(stateDir, second)!.state).toBe("staged");
    expect(await flags.getState(`launch.${APP}.second`)).not.toBe("on");
    advance(61);
    await autoRelease(short);
    expect(readRelease(stateDir, second)!.state).toBe("live");
  });

  it("uses each app's own flag client (flagClientFor), not one shared client", async () => {
    const apps = [appWithPolicy(POLICY)];
    await firstLaunchByHand();
    tagRelease("1.1.0", "second");
    await reconcileOnce();
    const seen: string[] = [];
    const other = new FlagFileClient(stateDir, now);
    const wrong = { getState: async () => { throw new Error("shared client used"); }, setState: async () => { throw new Error("shared client used"); } } as unknown as FlagFileClient;
    const report = await runAutoRelease({
      backend, stateDir, apps, flagClient: wrong,
      flagClientFor: (a) => { seen.push(a.app.slug); return other; },
      rollout: driver, health, notifier, now,
    });
    expect(report.errors).toEqual([]);
    expect(seen).toContain(APP);
    expect(report.actions[0]).toMatchObject({ action: "staged" });
  });

  it("while live (inside the watch window): flips the flag OFF and rolls back", async () => {
    const apps = [appWithPolicy(POLICY)];
    await firstLaunchByHand();
    const second = tagRelease("1.1.0", "second");
    for (let i = 0; i < 4; i++) {
      await reconcileOnce();
      await autoRelease(apps);
      advance(61);
    }
    expect(readRelease(stateDir, second)!.state).toBe("live");

    health.reading = { crash_free_users_pct: 98.0, sessions: 800 };
    await autoRelease(apps);
    await reconcileOnce(); // the flag poll agrees: OFF and rolled_back, no further transition

    const rec = readRelease(stateDir, second)!;
    expect(rec.state).toBe("rolled_back");
    expect(rec.transitions.at(-1)).toMatchObject({ to: "rolled_back", by: "auto-release" });
    expect(await flags.getState(`launch.${APP}.second`)).toBe("off");
    expect(driver.calls.at(-1)).toBe(`${second}:halt`);
    expect(notifier.sent.at(-1)).toMatchObject({ status: "open", title: `${second} rolled back` });
  });

  it("an unknown reading (too few sessions, or none) holds: never advances, never rolls back", async () => {
    const apps = [appWithPolicy(POLICY)];
    await firstLaunchByHand();
    const second = tagRelease("1.1.0", "second");
    await reconcileOnce();
    await autoRelease(apps); // → staged 10%
    for (const reading of [null, { crash_free_users_pct: 50, sessions: 3 }]) {
      health.reading = reading;
      advance(500);
      const report = await autoRelease(apps);
      expect(report.actions).toMatchObject([{ action: "hold" }]);
    }
    expect(readRelease(stateDir, second)!.state).toBe("staged");
    expect(driver.calls).toEqual([`${second}:10`]);
  });
});

describe("auto-release: nothing moves without the first-launch record or the policy", () => {
  it("with no first-launch record, a dark release stays dark", async () => {
    const apps = [appWithPolicy(POLICY)];
    const second = tagRelease("1.1.0", "second");
    for (let i = 0; i < 5; i++) {
      await reconcileOnce();
      const report = await autoRelease(apps);
      expect(report.skipped).toContainEqual({ release_id: second, reason: "no first-launch record for this app" });
      advance(61);
    }
    expect(readRelease(stateDir, second)!.state).toBe("shipped_dark");
    expect(driver.calls).toEqual([]);
    expect(notifier.sent).toEqual([]);
    expect(existsSync(join(stateDir, "rollouts"))).toBe(false);
  });

  it("with the policy absent (the default) or auto_promote false, nothing moves", async () => {
    await firstLaunchByHand();
    const second = tagRelease("1.1.0", "second");
    for (const apps of [[appWithPolicy(null)], [appWithPolicy({ ...POLICY, auto_promote: false })]]) {
      for (let i = 0; i < 3; i++) {
        await reconcileOnce();
        await autoRelease(apps);
        advance(61);
      }
    }
    expect(readRelease(stateDir, second)!.state).toBe("shipped_dark");
    expect(driver.calls).toEqual([]);
  });

  it("the policy defaults to off when the block is present but auto_promote is omitted", () => {
    const { auto_promote: _a, ...rest } = POLICY;
    expect(appWithPolicy(rest).release_policy!.auto_promote).toBe(false);
  });

  it("a release tagged before the first launch was recorded is left alone", async () => {
    const apps = [appWithPolicy(POLICY)];
    const early = tagRelease("0.9.0", "early");
    await reconcileOnce(); // early → shipped_dark (flag OFF, never flipped)
    await firstLaunchByHand();
    await reconcileOnce();
    const report = await autoRelease(apps);
    expect(report.skipped).toContainEqual({ release_id: early, reason: "tagged before the first launch was recorded" });
    expect(readRelease(stateDir, early)!.state).toBe("shipped_dark");
  });
});

describe("first-launch record", () => {
  it("refuses a release that was never live", async () => {
    const id = tagRelease("1.0.0", "first");
    expect(() => recordFirstLaunch({ stateDir, app: APP, release: readRelease(stateDir, id), by: "owner", now }))
      .toThrow(/never been live/);
    expect(readFirstLaunch(stateDir, APP)).toBeNull();
  });

  it("refuses a release the policy took live, a wrong app, and an empty or agent --by", async () => {
    let r = newRelease({ releaseId: "rel_aurora_web_2.0.0", app: APP, surface: "web", version: "2.0.0" });
    r = { ...r, flag: "launch.aurora.x" };
    for (const to of ["tagged", "built", "tested", "uploaded", "staged"] as const) r = appendTransition(r, to, "ci", now);
    const autoLive = appendTransition(r, "live", "auto-release", now);
    expect(() => recordFirstLaunch({ stateDir, app: APP, release: autoLive, by: "owner", now })).toThrow(/auto-release/);

    const handLive = appendTransition(r, "live", "flag-poll", now);
    expect(() => recordFirstLaunch({ stateDir, app: "other", release: handLive, by: "owner", now })).toThrow(/belongs to/);
    expect(() => recordFirstLaunch({ stateDir, app: APP, release: handLive, by: " ", now })).toThrow(/--by/);
    expect(() => recordFirstLaunch({ stateDir, app: APP, release: handLive, by: "auto-release", now })).toThrow(/--by/);
  });

  it("is written once and never overwritten", async () => {
    const first = await firstLaunchByHand();
    const again = recordFirstLaunch({ stateDir, app: APP, release: null, by: "someone-else", now });
    expect(again.created).toBe(false);
    expect(again.record).toMatchObject({ release_id: first, recorded_by: "owner" });
  });
});

describe("auto-release: edge cases from review", () => {
  it("leaves a release alone when its flag is shared with another release (multi-surface launch)", async () => {
    const apps = [appWithPolicy(POLICY)];
    await firstLaunchByHand();
    const second = tagRelease("1.1.0", "second");
    // A sibling surface bound to the same launch flag.
    let sib = newRelease({ releaseId: `rel_${APP}_web_1.1.0`, app: APP, surface: "web", version: "1.1.0" });
    sib = { ...sib, flag: `launch.${APP}.second` };
    for (const to of ["tagged", "built", "tested", "uploaded"] as const) sib = appendTransition(sib, to, "ci", now);
    writeRelease(stateDir, sib);

    await reconcileOnce();
    const report = await autoRelease(apps);
    const reason = "flag shared with another release; launch it by hand";
    expect(report.skipped).toContainEqual({ release_id: second, reason });
    expect(report.skipped).toContainEqual({ release_id: sib.release_id, reason });
    expect(readRelease(stateDir, second)!.state).toBe("shipped_dark");
    expect(driver.calls).toEqual([]);
  });

  it("skips a dark release whose flag is already ON (the flag poll takes it live)", async () => {
    const apps = [appWithPolicy(POLICY)];
    await firstLaunchByHand();
    const second = tagRelease("1.1.0", "second");
    await reconcileOnce(); // → shipped_dark
    await flags.setState(`launch.${APP}.second`, true);
    const report = await autoRelease(apps);
    expect(report.skipped).toContainEqual({ release_id: second, reason: "flag already ON; the flag poll takes it live" });
    expect(driver.calls).toEqual([]);
  });

  it("does not stage a production-track Android build still awaiting Play review", async () => {
    const apps = [appWithPolicy(POLICY)];
    await firstLaunchByHand();
    let r = newRelease({ releaseId: `rel_${APP}_android_1.1.0`, app: APP, surface: "android", version: "1.1.0" });
    r = { ...r, flag: `launch.${APP}.droid`, external_refs: { play_track: "production" } };
    for (const to of ["tagged", "built", "tested", "uploaded"] as const) r = appendTransition(r, to, "ci", now);
    writeRelease(stateDir, r);
    await autoRelease(apps);
    expect(readRelease(stateDir, r.release_id)!.state).toBe("uploaded");
    expect(driver.calls).toEqual([]);
  });

  it("recovers a release left staged without a rollout record instead of stranding it", async () => {
    const apps = [appWithPolicy(POLICY)];
    await firstLaunchByHand();
    const second = tagRelease("1.1.0", "second");
    await reconcileOnce();
    await autoRelease(apps); // → staged
    rmSync(join(stateDir, "rollouts"), { recursive: true, force: true }); // simulate a lost write
    const report = await autoRelease(apps);
    expect(report.actions).toMatchObject([{ release_id: second, action: "hold" }]);
    expect(readRollout(stateDir, second)).toMatchObject({ status: "active", stage_index: 0 });
    for (let i = 0; i < 6; i++) {
      advance(61);
      await reconcileOnce();
      await autoRelease(apps);
    }
    expect(readRelease(stateDir, second)!.state).toBe("live");
  });

  it("tolerates the flag poll projecting live between the flip and the policy's own write", async () => {
    const apps = [appWithPolicy(POLICY)];
    await firstLaunchByHand();
    const second = tagRelease("1.1.0", "second");
    await reconcileOnce();
    // Interleave a reconcile right after every flag write, as a concurrent cron run would.
    const realSet = flags.setState.bind(flags);
    flags.setState = async (key: string, on: boolean) => {
      await realSet(key, on);
      await reconcile({ backend, sources: [flagPollSource(flags)], now });
    };
    const reports = [];
    for (let i = 0; i < 4; i++) {
      reports.push(await autoRelease(apps));
      advance(61);
    }
    expect(reports.flatMap((r) => r.errors)).toEqual([]);
    expect(readRelease(stateDir, second)!.state).toBe("live");
    expect(notifier.sent.at(-1)!.title).toBe(`${second} is live`);
  });

  it("does not clobber the flag poll's concurrent live projection (no duplicate live transition)", async () => {
    const apps = [appWithPolicy(POLICY)];
    await firstLaunchByHand();
    const second = tagRelease("1.1.0", "second");
    await reconcileOnce();
    const realSet = flags.setState.bind(flags);
    flags.setState = async (key: string, on: boolean) => {
      await realSet(key, on);
      await reconcile({ backend, sources: [flagPollSource(flags)], now });
    };
    for (let i = 0; i < 4; i++) {
      await autoRelease(apps);
      advance(61);
    }
    const rec = readRelease(stateDir, second)!;
    expect(rec.transitions.filter((t) => t.to === "live")).toHaveLength(1);
    expect(rec.transitions.find((t) => t.to === "live")!.by).not.toBe("auto-release"); // the poll's write survived
  });

  it("a stage list lengthened mid-rollout never moves a 100% rollout backwards", async () => {
    await firstLaunchByHand();
    const second = tagRelease("1.1.0", "second");
    const apps = [appWithPolicy({ ...POLICY, stages: [10, 100] })];
    for (let i = 0; i < 4; i++) {
      await reconcileOnce();
      await autoRelease(apps);
      advance(61);
    }
    expect(readRelease(stateDir, second)!.state).toBe("live");
    const before = [...driver.calls];
    await autoRelease([appWithPolicy({ ...POLICY, stages: [10, 25, 50, 100] })]);
    expect(driver.calls).toEqual(before); // no setPercent below 100
    expect(readRollout(stateDir, second)!.percent).toBe(100);
  });
});

describe("notifications ride the existing approval-webhook path", () => {
  it("makeNotifier's WebhookNotifier receives each auto-release step (fake webhook, no network)", async () => {
    const posted: Array<{ url: string; body: { text: string; proposal_id: string } }> = [];
    vi.stubGlobal("fetch", vi.fn(async (url: string, init: { body: string }) => {
      posted.push({ url, body: JSON.parse(init.body) });
      return new Response("ok", { status: 200 });
    }));
    setSecretStore({ get: (n) => (n === "HALYARD_APPROVAL_WEBHOOK" ? "https://hooks.invalid/approve" : undefined) });
    const org = loadOrgConfig(join(ROOT, "halyard.config.yml"));
    const webhook = makeNotifier(org, stateDir, now);

    const apps = [appWithPolicy(POLICY)];
    await firstLaunchByHand();
    const second = tagRelease("1.1.0", "second");
    await reconcileOnce();
    await runAutoRelease({ backend, stateDir, apps, flagClient: flags, rollout: driver, health, notifier: webhook, now });

    expect(posted).toHaveLength(1);
    expect(posted[0]!.url).toBe("https://hooks.invalid/approve");
    expect(posted[0]!.body.text).toContain(`${second} staged at 10%`);
    expect(posted[0]!.body.text).not.toContain("halyard approve"); // a notice, not a request
  });
});

describe("with the arm switch off, an auto-released launch publishes nothing", () => {
  it("endpoint secrets resolve and HALYARD_LIVE_PUBLISH is set, yet no owned channel is called", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    process.env.HALYARD_LIVE_PUBLISH = "1"; // as the reconcile cron sets it today
    setSecretStore({ get: (n) => (n.endsWith("_PUBLISH_URL") || n.endsWith("_SEND_URL") ? "https://cms.invalid" : undefined) });
    const org = loadOrgConfig(join(ROOT, "halyard.config.yml"));

    const apps = [appWithPolicy(POLICY)];
    await firstLaunchByHand();
    const second = tagRelease("1.1.0", "second");
    for (let i = 0; i < 4; i++) {
      await reconcileOnce();
      await autoRelease(apps);
      advance(61);
    }
    expect(readRelease(stateDir, second)!.state).toBe("live");

    const publisher = makePublisher(org, stateDir, now);
    expect(publisher).toBeInstanceOf(FilePublisher);
    await firePublicity({
      org, apps, drafter: new TemplateDrafter(), publisher, notifier: new CapturingNotifier(),
      voiceCanon: [], backend, now,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("evaluateHealth (the gate is arithmetic)", () => {
  const h = { crash_free_users_pct_min: 99.5, min_sessions: 100 };
  it.each([
    [null, "unknown"],
    [{ crash_free_users_pct: 10, sessions: 99 }, "unknown"],
    [{ crash_free_users_pct: 99.4, sessions: 100 }, "fail"],
    [{ crash_free_users_pct: 99.5, sessions: 100 }, "pass"],
  ] as const)("%o → %s", (reading, verdict) => {
    expect(evaluateHealth(reading, h).verdict).toBe(verdict);
  });
});
