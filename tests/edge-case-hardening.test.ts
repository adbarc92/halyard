import { execFileSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ZodError } from "zod";
import { RuleTriageClassifier } from "../src/halyard/agents/triage/rule-classifier.js";
import { runTriage } from "../src/halyard/agents/triage/triage-runner.js";
import { loadAppConfig, loadOrgConfig, validateAppConfig } from "../src/halyard/config/loader.js";
import type { Proposal } from "../src/halyard/contracts/proposal.schema.js";
import type { Release } from "../src/halyard/contracts/release.schema.js";
import type { ReleaseState } from "../src/halyard/contracts/state.js";
import { approveProposal } from "../src/halyard/coordinator/approve.js";
import { evaluateHealth, readRollout, rolloutPath, runAutoRelease } from "../src/halyard/coordinator/auto-release.js";
import { collectChangelog } from "../src/halyard/coordinator/changelog.js";
import { firstLaunchPath, readFirstLaunch } from "../src/halyard/coordinator/first-launch.js";
import { makeGitBackend } from "../src/halyard/coordinator/git-backend.js";
import { launchPath, newLaunch, readLaunch, writeLaunch } from "../src/halyard/coordinator/launch-store.js";
import { listProposals, proposalPath, readProposal, writeProposal } from "../src/halyard/coordinator/proposals.js";
import { appendTransition, newRelease, releasePath, writeRelease } from "../src/halyard/coordinator/record-store.js";
import {
  DEFAULT_SWEEP_WINDOW_MS,
  estimateCronIntervalMs,
  isCronDue,
} from "../src/halyard/coordinator/schedule.js";
import { LivePlayClient } from "../src/halyard/coordinator/sources/play-client.js";
import { stateFileStem } from "../src/halyard/coordinator/state-file.js";
import { FlagFileClient } from "../src/halyard/flags/file-client.js";
import { runCertWatch } from "../src/halyard/maintenance/cert-watch.js";
import { runDeadlineWatch } from "../src/halyard/maintenance/deadlines.js";
import { runRenovate } from "../src/halyard/maintenance/renovate.js";
import { daysUntil, type DependencyUpdate } from "../src/halyard/maintenance/types.js";
import { runFullReconcile } from "../src/halyard/orchestration/full-reconcile.js";
import { appendToCanon } from "../src/halyard/publicity/canon-store.js";
import { markAnnounced, readAnnounced } from "../src/halyard/publicity/ledger.js";
import { FileNotifier, type Notifier } from "../src/halyard/publicity/notify.js";
import { readVoiceCanon } from "../src/halyard/publicity/voice-canon.js";
import { makeEntitlement, resetEntitlement, setEntitlement } from "../src/halyard/licensing/index.js";
import { envSecretStore, setSecretStore } from "../src/halyard/secrets/resolve.js";
import { ShellCommandRunner } from "../src/halyard/surfaces/command-runner.js";

/** Regressions for damaged state files, hostile ids, invalid numbers/dates and cron edges. Offline. */

const org = loadOrgConfig(resolve("halyard.config.yml"));
const app = loadAppConfig(resolve("apps/aurora/app.yml"));
const NOW = "2026-06-09T10:00:00.000Z"; // a Tuesday
const now = () => NOW;

class RecordingNotifier implements Notifier {
  readonly sent: Proposal[] = [];
  async notify(p: Proposal): Promise<void> {
    this.sent.push(p);
  }
}

let stateDir: string;
let canonDir: string;
let backend: ReturnType<typeof makeGitBackend>;
let notifier: RecordingNotifier;

beforeEach(() => {
  stateDir = mkdtempSync(join(tmpdir(), "halyard-edge-"));
  canonDir = join(stateDir, "canon");
  backend = makeGitBackend({ stateDir, canonDir });
  notifier = new RecordingNotifier();
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  setSecretStore(envSecretStore);
  resetEntitlement();
  rmSync(stateDir, { recursive: true, force: true });
});

function putJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(value), "utf8");
}

function proposal(id: string, over: Partial<Proposal> = {}): Proposal {
  return {
    proposal_id: id, kind: "dependency_update", app: "aurora",
    title: "t", body: "b", status: "open", created_at: NOW, ...over,
  };
}

function seedRelease(
  surface: Release["surface"],
  states: readonly ReleaseState[],
  flag: string | null = null,
  slug = "aurora",
): Release {
  let r = newRelease({ releaseId: `rel_${slug}_${surface}_1.0.0`, app: slug, surface, version: "1.0.0" });
  r = { ...r, flag };
  for (const to of states) r = appendTransition(r, to, "ci", now);
  writeRelease(stateDir, r);
  return r;
}

describe("state file names are safe for any id", () => {
  it.each(["prop_dep_aurora_zod", "prop_autorel_rel_a_web_1.0.0_at50", "canon_x-y@1+2", ".."])(
    "leaves the ordinary id %j unchanged, so existing files keep their names",
    (id) => expect(stateFileStem(id)).toBe(id),
  );

  it.each(["a/b", "a\\b", "../../escape", "a:b", 'a*?"<>|b', "a\u0000b", "a\nb"])(
    "encodes %j to a single path segment",
    (id) => {
      const path = proposalPath(stateDir, id);
      expect(dirname(path)).toBe(join(stateDir, "proposals"));
      expect(basename(path)).not.toMatch(/[/\\:*?"<>|]|\p{Cc}/u);
    },
  );

  it("never maps two ids to one name, even when an id already looks encoded", () => {
    const ids = ["a/b", "a%2Fb", "a%252Fb", "a\\b", "a:b", "ab"];
    expect(new Set(ids.map(stateFileStem)).size).toBe(ids.length);
  });
});

describe("proposal ids built from upstream text", () => {
  const scoped = (id: string): DependencyUpdate => ({
    id, name: id, updateType: "major", from: "1.0.0", to: "2.0.0", pr: 7,
  });
  const renovate = (updates: DependencyUpdate[]) =>
    runRenovate({
      backend, apps: [app], notifier, now,
      provider: { listUpdates: async () => updates },
      mergeClient: { merge: async () => {} },
    });

  it("a scoped package update is listed in the queue, stays deduplicated, and resolves when its PR closes", async () => {
    const id = "prop_dep_aurora_@types/node";
    expect((await renovate([scoped("@types/node")])).proposed).toHaveLength(1);
    expect(listProposals(stateDir).map((p) => p.proposal_id)).toEqual([id]);

    expect((await renovate([scoped("@types/node")])).proposed).toHaveLength(0);
    expect(notifier.sent).toHaveLength(1);

    await renovate([]);
    expect(readProposal(stateDir, id)!.status).toBe("resolved");
  });

  it("an id with `..` segments cannot write outside state/proposals", async () => {
    await renovate([scoped("x/../../../escaped")]);
    expect(readdirSync(stateDir)).toEqual(["proposals"]);
    expect(existsSync(join(dirname(stateDir), "escaped.json"))).toBe(false);
    expect(listProposals(stateDir)).toHaveLength(1);
  });

  it("an approved post whose channel contains a slash still reaches the voice canon", async () => {
    const id = "prop_post_lnch_aurora_x_forum/dev_web";
    writeProposal(stateDir, proposal(id, { kind: "social_post", channel: "forum/dev" }));
    const { canonAppended } = await approveProposal({ backend, proposalId: id, finalText: "the final copy", now });
    expect(canonAppended).toBe(true);
    const canon = readVoiceCanon(canonDir);
    expect(canon).toHaveLength(1);
    expect(canon[0]).toContain("the final copy");
  });

  it("the file notifier writes one flat file per proposal", async () => {
    const files = new FileNotifier(stateDir, now);
    await files.notify(proposal("prop_a/b"));
    await files.notify(proposal("prop_a/b"));
    await files.notify(proposal("prop_a:b"));
    const names = readdirSync(join(stateDir, "notifications"));
    expect(names).toHaveLength(2);
    expect(names.every((n) => n.endsWith(".json"))).toBe(true);
  });
});

describe("state files written before names were encoded are still found", () => {
  const id = "prop_deadline_aurora_50%";
  const dir = (kind: string) => join(stateDir, kind);
  /** A file as older versions wrote it: named by the raw id. */
  const putLegacy = (kind: string, p: Proposal) => putJson(join(dir(kind), `${p.proposal_id}.json`), p);
  const watch = (date = "2026-06-20T00:00:00.000Z") =>
    runDeadlineWatch({
      backend, apps: [app], notifier, now,
      provider: { getDeadlines: async () => [{ id: "50%", title: "Rollout", date }] },
    });

  it("an approved proposal is not recreated or re-notified, and reading does not touch it", async () => {
    putLegacy("proposals", proposal(id, { kind: "platform_deadline", status: "approved" }));
    expect((await watch()).created).toEqual([]);
    expect(notifier.sent).toEqual([]);
    expect(readProposal(stateDir, id)!.status).toBe("approved");
    expect(readdirSync(dir("proposals"))).toEqual([`${id}.json`]);
  });

  it("the next write moves it to the encoded name, leaving one record", async () => {
    putLegacy("proposals", proposal(id, { kind: "platform_deadline" }));
    await watch("2026-06-01T00:00:00.000Z"); // passed → resolved
    expect(readdirSync(dir("proposals"))).toEqual([basename(proposalPath(stateDir, id))]);
    expect(listProposals(stateDir)).toMatchObject([{ proposal_id: id, status: "resolved" }]);
  });

  it("a notifier marker still suppresses the repeat notification", async () => {
    const marker = join(dir("notifications"), `${id}.json`);
    putJson(marker, { proposal_id: id, text: "sent before", sent_at: NOW });
    const before = readFileSync(marker, "utf8");
    await new FileNotifier(stateDir, now).notify(proposal(id));
    expect(readdirSync(dir("notifications"))).toEqual([`${id}.json`]);
    expect(readFileSync(marker, "utf8")).toBe(before);
  });

  // `a%2Fb.json` is the old name of `a%2Fb` and the encoded name of `a/b`.
  it("an old file is not mistaken for, or overwritten by, the id that encodes to its name", async () => {
    putLegacy("proposals", proposal("a%2Fb", { status: "approved" }));
    putLegacy("proposals", proposal("a%252Fb", { status: "dismissed" })); // sits where `a%2Fb` must move
    expect(readProposal(stateDir, "a/b")).toBeNull();

    writeProposal(stateDir, proposal("a/b"));
    expect(readdirSync(dir("proposals"))).toHaveLength(3);
    expect(readProposal(stateDir, "a/b")!.status).toBe("open");
    expect(readProposal(stateDir, "a%2Fb")!.status).toBe("approved");
    expect(readProposal(stateDir, "a%252Fb")!.status).toBe("dismissed");

    const files = new FileNotifier(stateDir, now);
    putLegacy("notifications", proposal("a%2Fb"));
    await files.notify(proposal("a/b"));
    await files.notify(proposal("a%2Fb"));
    expect(readdirSync(dir("notifications"))).toHaveLength(2);
  });

  it("new colliding ids stay distinct: an encoded file is never taken for an old one", () => {
    writeProposal(stateDir, proposal("a/b", { status: "approved" }));
    expect(readProposal(stateDir, "a%2Fb")).toBeNull();
    writeProposal(stateDir, proposal("a%2Fb"));
    expect(readProposal(stateDir, "a/b")!.status).toBe("approved");
    expect(readProposal(stateDir, "a%2Fb")!.status).toBe("open");
    expect(listProposals(stateDir)).toHaveLength(2);
  });

  it("the fallback never looks outside the directory", () => {
    putJson(join(stateDir, "escaped.json"), proposal("../escaped"));
    expect(readProposal(stateDir, "../escaped")).toBeNull();
  });

  it.skipIf(process.platform === "win32")("finds an old name that only POSIX allowed", () => {
    putLegacy("proposals", proposal("a:b", { status: "approved" }));
    expect(readProposal(stateDir, "a:b")!.status).toBe("approved");
  });

  it.skipIf(process.platform === "win32")("finds an old name containing a backslash on POSIX", () => {
    const backslash = "prop_a\\b";
    putLegacy("proposals", proposal(backslash, { status: "approved" }));
    expect(readdirSync(dir("proposals"))).toEqual([`${backslash}.json`]);
    expect(readProposal(stateDir, backslash)!.status).toBe("approved");
    writeProposal(stateDir, proposal(backslash, { status: "dismissed" }));
    expect(readdirSync(dir("proposals"))).toEqual([basename(proposalPath(stateDir, backslash))]);
  });

  it.runIf(process.platform === "win32")("a backslash is never followed as a separator on Windows", () => {
    putJson(join(dir("proposals"), "prop_a", "b.json"), proposal("prop_a\\b"));
    expect(readProposal(stateDir, "prop_a\\b")).toBeNull();
  });

  it("an existing canon entry is not appended again under its encoded name", () => {
    const entry = { id: "canon_50%", text: "new copy", approvedAt: NOW };
    mkdirSync(canonDir, { recursive: true });
    writeFileSync(join(canonDir, "canon_50%.md"), "old copy\n", "utf8");
    expect(appendToCanon(canonDir, entry)).toBe(false);
    expect(readdirSync(canonDir)).toEqual(["canon_50%.md"]);
    expect(readFileSync(join(canonDir, "canon_50%.md"), "utf8")).toBe("old copy\n");
  });

  it("a canon entry is not dropped because another id encodes to its old name", () => {
    expect(appendToCanon(canonDir, { id: "a/b", text: "one", approvedAt: NOW })).toBe(true);
    expect(appendToCanon(canonDir, { id: "a%2Fb", text: "two", approvedAt: NOW })).toBe(true);
    expect(appendToCanon(canonDir, { id: "a%2Fb", text: "two", approvedAt: NOW })).toBe(false);
    expect(readdirSync(canonDir)).toHaveLength(2);

    const lowerCanonDir = join(stateDir, "canon-lower");
    expect(appendToCanon(lowerCanonDir, { id: "a/b", text: "one", approvedAt: NOW })).toBe(true);
    expect(appendToCanon(lowerCanonDir, { id: "a%2fb", text: "two", approvedAt: NOW })).toBe(true);
    expect(appendToCanon(lowerCanonDir, { id: "a%2fb", text: "two", approvedAt: NOW })).toBe(false);
    expect(readdirSync(lowerCanonDir)).toHaveLength(2);
  });
});

describe("records older versions nested in subdirectories (ids containing a slash)", () => {
  const id = "prop_dep_aurora_@types/node";
  const nested = (kind: string) => join(stateDir, kind, "prop_dep_aurora_@types", "node.json");
  const renovate = (updates: DependencyUpdate[]) =>
    runRenovate({
      backend, apps: [app], notifier, now,
      provider: { listUpdates: async () => updates },
      mergeClient: { merge: async () => {} },
    });
  const update: DependencyUpdate = {
    id: "@types/node", name: "@types/node", updateType: "major", from: "1.0.0", to: "2.0.0", pr: 7,
  };

  it("is read and listed, is not proposed again, and moves to its encoded name when resolved", async () => {
    putJson(nested("proposals"), proposal(id));
    expect(readProposal(stateDir, id)!.proposal_id).toBe(id);
    expect(listProposals(stateDir).map((p) => p.proposal_id)).toEqual([id]);

    expect((await renovate([update])).proposed).toHaveLength(0);
    expect(notifier.sent).toEqual([]);
    expect(existsSync(proposalPath(stateDir, id))).toBe(false);

    await renovate([]);
    expect(existsSync(nested("proposals"))).toBe(false);
    expect(existsSync(proposalPath(stateDir, id))).toBe(true);
    expect(listProposals(stateDir)).toMatchObject([{ proposal_id: id, status: "resolved" }]);
  });

  it("is listed once when an encoded file for the same id already exists", () => {
    writeProposal(stateDir, proposal(id, { status: "approved" }));
    putJson(nested("proposals"), proposal(id));
    expect(listProposals(stateDir)).toMatchObject([{ proposal_id: id, status: "approved" }]);
  });

  it("a nested notifier marker still suppresses the repeat notification", async () => {
    putJson(nested("notifications"), { proposal_id: id, text: "sent before", sent_at: NOW });
    await new FileNotifier(stateDir, now).notify(proposal(id));
    expect(readdirSync(join(stateDir, "notifications"))).toEqual(["prop_dep_aurora_@types"]);
  });

  it.each(["../escape", "a/../b", "a/./b", "a//b", "/a", "a/"])("does not follow the id %j", (bad) => {
    const target = join(stateDir, "proposals", `${bad}.json`);
    putJson(target, proposal(bad));
    const before = readFileSync(target, "utf8");
    expect(readProposal(stateDir, bad)).toBeNull();
    writeProposal(stateDir, proposal(bad, { status: "approved" }));
    expect(readProposal(stateDir, bad)!.status).toBe("approved");
    expect(readFileSync(target, "utf8")).toBe(before);
  });

  it("does not follow a symlinked directory out of the state directory", () => {
    const outside = join(stateDir, "outside");
    putJson(join(outside, "node.json"), proposal(id));
    mkdirSync(join(stateDir, "proposals"));
    symlinkSync(outside, dirname(nested("proposals")), "junction"); // the type only matters on Windows
    expect(existsSync(nested("proposals"))).toBe(true);
    expect(readProposal(stateDir, id)).toBeNull();
    expect(listProposals(stateDir)).toEqual([]);
  });
});

describe("publicity ledger: damage stops, it never re-publishes", () => {
  const id = "lnch_aurora_x";
  const path = () => join(stateDir, "publicity", "ledgers", `${id}.json`);

  it.each([
    ["no announced list", { launch_id: id }],
    ["null announced", { launch_id: id, announced: null }],
    ["a string instead of a list", { launch_id: id, announced: "surface:web" }],
    ["a non-string entry", { launch_id: id, announced: [1] }],
    ["a bare array", ["surface:web"]],
    ["null", null],
  ])("throws on %s and leaves the file alone", (_name, value) => {
    putJson(path(), value);
    const before = readFileSync(path(), "utf8");
    expect(() => readAnnounced(stateDir, id)).toThrow(ZodError);
    expect(() => markAnnounced(stateDir, id, "launch")).toThrow(ZodError);
    expect(readFileSync(path(), "utf8")).toBe(before);
  });

  it("throws on another launch's ledger", () => {
    putJson(path(), { launch_id: "lnch_aurora_other", announced: ["launch"] });
    expect(() => readAnnounced(stateDir, id)).toThrow(/expected "lnch_aurora_x"/);
  });

  it("a missing or empty ledger still means nothing announced", () => {
    expect(readAnnounced(stateDir, id)).toEqual(new Set());
    putJson(path(), { launch_id: id, announced: [] });
    expect(readAnnounced(stateDir, id)).toEqual(new Set());
    markAnnounced(stateDir, id, "launch");
    markAnnounced(stateDir, id, "launch");
    expect(JSON.parse(readFileSync(path(), "utf8"))).toEqual({ launch_id: id, announced: ["launch"] });
  });
});

describe("records stored under another id are refused", () => {
  it("launch", () => {
    const launch = newLaunch({
      app: "aurora", feature: "x", title: "X", narrativeSeed: "n", announcePolicy: "per_surface",
      tier: "standard", flag: "launch.aurora.x", createdBy: "ci", createdAt: NOW,
    });
    writeLaunch(stateDir, launch);
    expect(readLaunch(stateDir, launch.launch_id)).toEqual(launch);
    putJson(launchPath(stateDir, "lnch_aurora_copy"), launch);
    expect(() => readLaunch(stateDir, "lnch_aurora_copy")).toThrow(/expected "lnch_aurora_copy"/);
  });

  it("rollout", () => {
    const record = {
      release_id: "rel_aurora_web_1.0.0", app: "aurora", status: "active", stage_index: 2, percent: 100,
      stage_started_at: NOW, events: [],
    };
    putJson(rolloutPath(stateDir, record.release_id), record);
    expect(readRollout(stateDir, record.release_id)).toEqual(record);
    putJson(rolloutPath(stateDir, "rel_aurora_web_1.0.1"), record);
    expect(() => readRollout(stateDir, "rel_aurora_web_1.0.1")).toThrow(/expected "rel_aurora_web_1.0.1"/);
  });

  it("first launch: another app's record does not unlock auto-release", async () => {
    const release = seedRelease("web", ["tagged", "built", "tested", "uploaded"], "launch.aurora.x");
    putJson(firstLaunchPath(stateDir, "aurora"), {
      app: "borealis", release_id: "rel_borealis_web_1.0.0", recorded_by: "owner",
      recorded_at: "2026-01-01T00:00:00.000Z",
    });
    expect(() => readFirstLaunch(stateDir, "aurora")).toThrow(/belongs to app "borealis"/);

    const calls: number[] = [];
    const report = await runAutoRelease({
      backend, stateDir, notifier, now,
      apps: [validateAppConfig({ ...app, release_policy: { auto_promote: true } })],
      flagClient: new FlagFileClient(stateDir, now),
      rollout: { setPercent: async (_r, pct) => void calls.push(pct), halt: async () => {} },
      health: { read: async () => ({ crash_free_users_pct: 100, sessions: 10_000 }) },
    });
    expect(report.errors).toMatchObject([{ release_id: release.release_id }]);
    expect(report.actions).toEqual([]);
    expect(calls).toEqual([]);
    expect((await backend.records.read(release.release_id))!.state).toBe("uploaded");
  });
});

describe("NaN never passes a gate or closes an alert", () => {
  const health = { crash_free_users_pct_min: 99.5, min_sessions: 100 };
  it.each([
    [{ crash_free_users_pct: Number.NaN, sessions: 500 }],
    [{ crash_free_users_pct: 100, sessions: Number.NaN }],
    [{ crash_free_users_pct: Number.POSITIVE_INFINITY, sessions: 500 }],
    [{ crash_free_users_pct: 100, sessions: Number.POSITIVE_INFINITY }],
  ])("evaluateHealth(%o) is unknown", (reading) => {
    expect(evaluateHealth(reading, health).verdict).toBe("unknown");
  });

  it("a NaN crash-free reading leaves an open crash alert open; a real recovery closes it", async () => {
    seedRelease(
      "ios",
      ["tagged", "built", "tested", "uploaded", "in_review", "shipped_dark", "live"],
      "launch.aurora.x",
    );
    const triage = (crashFreePct: number) =>
      runTriage({
        backend, apps: [app], classifier: new RuleTriageClassifier(), notifier, now,
        sentryClient: { getReleaseHealth: async () => ({ crashFreePct, eventCount: 5000, topIssueTitle: "x" }) },
      });
    const statuses = () => listProposals(stateDir).map((p) => p.status);

    expect(await triage(90)).toHaveLength(1);
    expect(await triage(Number.NaN)).toHaveLength(0);
    expect(statuses()).toEqual(["open"]);
    await triage(99.9);
    expect(statuses()).toEqual(["resolved"]);
  });
});

describe("unparseable dates are errors, not 'nothing expiring'", () => {
  it("daysUntil throws on a bad date on either side, and keeps its boundaries", () => {
    expect(() => daysUntil("soon", NOW)).toThrow(/invalid date/);
    expect(() => daysUntil("", NOW)).toThrow(/invalid date/);
    expect(() => daysUntil("2026-13-45", NOW)).toThrow(/invalid date/);
    expect(() => daysUntil(NOW, "nope")).toThrow(/invalid date/);
    expect(daysUntil(NOW, NOW)).toBe(0);
    expect(daysUntil("2026-06-09T09:59:59.999Z", NOW)).toBe(-1);
  });

  it("a mistyped cert expiry is reported and does not resolve the open alert", async () => {
    const one = { ...app, maintenance: { ...app.maintenance, cert_watch: [{ kind: "authenticode" as const }] } };
    const watch = (notAfter: string) =>
      runCertWatch({
        backend, apps: [one], notifier, now,
        provider: { getCertStatus: async (_app, kind) => ({ kind, notAfter }) },
      });
    expect((await watch("2026-06-12T00:00:00.000Z")).created).toHaveLength(1);

    const bad = await watch("12th of June");
    expect(bad.errors).toHaveLength(1);
    expect(bad.errors[0]).toContain("12th of June");
    expect(readProposal(stateDir, "prop_cert_aurora_authenticode")!.status).toBe("open");
  });

  it("one bad deadline is reported while its siblings still alert", async () => {
    const result = await runDeadlineWatch({
      backend, apps: [app], notifier, now,
      provider: {
        getDeadlines: async () => [
          { id: "bad", title: "Bad", date: "TBD" },
          { id: "sdk/min", title: "SDK minimum", date: "2026-06-20T00:00:00.000Z" },
        ],
      },
    });
    expect(result.errors).toHaveLength(1);
    expect(result.errors[0]).toContain("aurora/bad");
    expect(result.created.map((p) => p.proposal_id)).toEqual(["prop_deadline_aurora_sdk/min"]);
    expect(listProposals(stateDir)).toHaveLength(1);
  });
});

describe("cron edges", () => {
  const MINUTE = 60_000;
  const DAY = 24 * 60 * MINUTE;
  const at = (iso: string) => new Date(iso);

  it("N/step runs from N to the end of the field", () => {
    const fires = Array.from({ length: 60 }, (_, m) => m).filter((m) =>
      isCronDue("5/15 * * * *", new Date(Date.UTC(2026, 5, 9, 10, m)), MINUTE),
    );
    expect(fires).toEqual([5, 20, 35, 50]);
  });

  it.each([
    ["0 9 * * 7", "2026-06-07T09:00:00.000Z", true], // Sunday
    ["0 9 * * 0", "2026-06-07T09:00:00.000Z", true],
    ["0 9 * * 5-7", "2026-06-07T09:00:00.000Z", true],
    ["0 9 * * 7", "2026-06-08T09:00:00.000Z", false], // Monday
    ["0 9 * * 5-7", "2026-06-04T09:00:00.000Z", false], // Thursday
    ["0 9 * * 1-5", "2026-06-07T09:00:00.000Z", false],
    ["0 9 * * 1/2", "2026-06-07T09:00:00.000Z", false],
  ])("day-of-week %s at %s → %s", (cron, iso, due) => {
    expect(isCronDue(cron, at(iso), MINUTE)).toBe(due);
  });

  it("sizes the window of daily and weekly sweeps, from on or just after a fire", () => {
    for (const from of ["2026-06-08T03:00:00.000Z", "2026-06-08T03:01:00.000Z"]) {
      expect(estimateCronIntervalMs("0 3 * * *", at(from))).toBe(DAY);
      expect(estimateCronIntervalMs("0 3 * * 1", at(from))).toBe(7 * DAY);
    }
  });

  it("still falls back when the cron does not fire twice within the horizon", () => {
    expect(estimateCronIntervalMs("0 0 29 2 *", at(NOW))).toBe(DEFAULT_SWEEP_WINDOW_MS);
    expect(estimateCronIntervalMs("0 0 29 2 *", at(NOW), 1234)).toBe(1234);
  });

  it("a daily sweep picks up a review poll scheduled at another hour", () => {
    const sweep = at("2026-06-09T03:00:00.000Z");
    expect(isCronDue("0 9 * * *", sweep, estimateCronIntervalMs("0 3 * * *", sweep))).toBe(true);
  });
});

describe("a failing poller's alert survives sweeps that skip the poller", () => {
  beforeEach(() => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    for (const name of [
      "ASC_KEY_ID", "ASC_ISSUER_ID", "ASC_PRIVATE_KEY", "SENTRY_AUTH_TOKEN",
      "HALYARD_LIVE_FLAGS", "HALYARD_LIVE_PUBLISH", "HALYARD_PUBLISH_ARMED",
    ]) {
      vi.stubEnv(name, undefined);
    }
    setSecretStore({ get: () => undefined });
  });

  it("stays open while the review poll is not due, and resolves once a due sweep is clean", async () => {
    const release = seedRelease("ios", ["tagged", "built", "tested", "uploaded"]);

    // The org sweeps every 20 minutes; aurora's iOS review poll runs every 30.
    const sweep = (time: string) =>
      runFullReconcile({ org, apps: [app], backend, stateDir, canonDir, now: () => `2026-06-09T${time}:00.000Z` });
    const alert = () => readProposal(stateDir, "prop_coord_aurora_asc-review-poll")?.status;

    const failed = await sweep("10:30"); // due, and ASC has no credentials
    expect(failed.reconcile.errors).toMatchObject([{ source: "asc-review-poll" }]);
    expect(alert()).toBe("open");

    const skipped = await sweep("10:50"); // not due: no information either way
    expect(skipped.reconcile.errors).toEqual([]);
    expect(alert()).toBe("open");

    rmSync(releasePath(stateDir, release.release_id));
    await sweep("11:00"); // due, with nothing left to fail
    expect(alert()).toBe("resolved");
  });

  it("two apps polled on schedules that never overlap fail and recover independently", async () => {
    setEntitlement(makeEntitlement({ tier: "pro", licensee: "test", features: ["multi-app"], expiresAt: null }));
    const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
    vi.stubEnv("ASC_KEY_ID", "key");
    vi.stubEnv("ASC_ISSUER_ID", "issuer");
    vi.stubEnv("ASC_PRIVATE_KEY", privateKey.export({ type: "pkcs8", format: "pem" }).toString());

    const appOn = (slug: string, review_poll_cron: string) =>
      validateAppConfig({
        ...app,
        app: { name: slug, slug },
        surfaces: { ...app.surfaces, ios: { ...app.surfaces.ios, asc_app_id: `asc-${slug}`, review_poll_cron } },
      });
    const apps = [appOn("aurora", "0 * * * *"), appOn("borealis", "30 * * * *")];
    for (const a of apps) seedRelease("ios", ["tagged", "built", "tested", "uploaded"], null, a.app.slug);

    // App Store Connect is down for exactly the apps in `failing`.
    const failing = new Set(["aurora", "borealis"]);
    vi.stubGlobal("fetch", async (url: string | URL) => {
      const slug = /\/apps\/asc-(\w+)\//.exec(String(url))?.[1];
      if (slug === undefined) throw new Error(`unexpected request: ${String(url)}`);
      if (failing.has(slug)) return new Response("", { status: 503 });
      const data = [{ attributes: { appStoreState: "PROCESSING_FOR_APP_STORE" } }];
      return new Response(JSON.stringify({ data }), { status: 200 });
    });

    /** Sweep, then report which apps errored and where both alerts stand. */
    const sweep = async (time: string, swept = apps) => {
      const { reconcile } = await runFullReconcile({
        org, apps: swept, backend, stateDir, canonDir, now: () => `2026-06-09T${time}:00.000Z`,
      });
      const status = (slug: string) => readProposal(stateDir, `prop_coord_${slug}_asc-review-poll`)?.status;
      return {
        errored: reconcile.errors.map((e) => [e.app, e.release_id]),
        aurora: status("aurora"),
        borealis: status("borealis"),
      };
    };
    const aurora = ["aurora", "rel_aurora_ios_1.0.0"];
    const borealis = ["borealis", "rel_borealis_ios_1.0.0"];

    // Aurora is due at :00 and Borealis at :40 (its :30); neither is due at :20.
    expect(await sweep("10:00")).toEqual({ errored: [aurora], aurora: "open", borealis: undefined });
    expect(await sweep("10:40")).toEqual({ errored: [borealis], aurora: "open", borealis: "open" });

    failing.delete("aurora");
    expect(await sweep("11:00")).toEqual({ errored: [], aurora: "resolved", borealis: "open" });
    expect(await sweep("11:20")).toEqual({ errored: [], aurora: "resolved", borealis: "open" });

    failing.delete("borealis");
    failing.add("aurora");
    expect(await sweep("12:00")).toEqual({ errored: [aurora], aurora: "open", borealis: "open" });
    expect(await sweep("12:40")).toEqual({ errored: [], aurora: "open", borealis: "resolved" });

    // A run limited to Borealis says nothing about Aurora.
    expect(await sweep("13:40", apps.slice(1))).toEqual({ errored: [], aurora: "open", borealis: "resolved" });
  });

  it("an app-less alert from an older version stays open until the next poll, then hands over", async () => {
    const legacyId = "prop_coord_asc-review-poll";
    writeProposal(stateDir, proposal(legacyId, { kind: "coordinator_error", app: "_coordinator" }));
    seedRelease("ios", ["tagged", "built", "tested", "uploaded"]);
    const openAfter = async (time: string) => {
      await runFullReconcile({
        org, apps: [app], backend, stateDir, canonDir, now: () => `2026-06-09T${time}:00.000Z`,
      });
      return listProposals(stateDir).filter((p) => p.status === "open").map((p) => p.proposal_id);
    };
    expect(await openAfter("10:50")).toEqual([legacyId]); // not due
    expect(await openAfter("11:00")).toEqual(["prop_coord_aurora_asc-review-poll"]); // due, no credentials
  });
});

describe("LivePlayClient reads only its own build", () => {
  const release = {
    release_id: "rel_aurora_android_1.0.0",
    external_refs: { play_version_code: "42", play_track: "production" },
  } as unknown as Release;

  function stubPlay(releases: unknown): void {
    const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    vi.stubEnv(
      "SUPPLY_JSON_KEY_DATA",
      JSON.stringify({
        client_email: "test@example.com",
        private_key: privateKey.export({ type: "pkcs8", format: "pem" }).toString(),
      }),
    );
    vi.stubGlobal("fetch", async (url: string | URL) => {
      const u = String(url);
      const body = u.includes("oauth2") ? { access_token: "t" } : u.endsWith("/edits") ? { id: "e1" } : { releases };
      return new Response(JSON.stringify(body), { status: 200 });
    });
  }

  it.each([
    ["an older completed release", [{ status: "completed", versionCodes: ["41"] }]],
    ["a release with no version codes", [{ status: "completed" }]],
    ["an empty track", []],
    ["no releases field", undefined],
  ])("%s does not approve this build", async (_name, releases) => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    stubPlay(releases);
    expect(await new LivePlayClient("com.example.aurora").getReviewStatus(release)).toBe("processing");
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("versionCode 42 is not on the Play 'production' track"));
  });

  it("uses the matching release, wherever it is in the list", async () => {
    stubPlay([
      { status: "completed", versionCodes: ["41"] },
      { status: "halted", versionCodes: ["40", "42"] },
    ]);
    expect(await new LivePlayClient("com.example.aurora").getReviewStatus(release)).toBe("rejected");
  });
});

describe("changelog of a re-run older version (real git)", () => {
  it("ranges from the tag before it, not from a newer tag", async () => {
    const repo = join(stateDir, "repo");
    mkdirSync(repo);
    let minute = 0;
    const git = (...args: string[]) => {
      const date = `2026-06-01T00:${String(minute).padStart(2, "0")}:00Z`;
      execFileSync(
        "git",
        ["-c", "user.name=t", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args],
        { cwd: repo, stdio: "ignore", env: { ...process.env, GIT_AUTHOR_DATE: date, GIT_COMMITTER_DATE: date } },
      );
    };
    git("init");
    for (const [version, subject] of [
      ["1.0.0", "feat: one"], ["1.1.0", "feat: two"], ["1.2.0", "feat: three"],
    ] as const) {
      minute++;
      git("commit", "--allow-empty", "-m", subject);
      git("tag", `web-v${version}`);
    }
    const changelog = (version: string) =>
      collectChangelog({
        runner: new ShellCommandRunner(), workdir: repo, app: "aurora", surface: "web", version,
        tagPattern: "{surface}-v{version}",
      });

    expect(await changelog("1.2.0")).toEqual(["feat: three"]);
    git("checkout", "--detach", "web-v1.1.0");
    expect(await changelog("1.1.0")).toEqual(["feat: two"]);
    git("checkout", "--detach", "web-v1.0.0");
    expect(await changelog("1.0.0")).toEqual(["feat: one"]);
  });
});
