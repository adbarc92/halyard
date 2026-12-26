import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import type { Release } from "../contracts/release.schema.js";

/**
 * The per-app "first launch was done by hand" record (M-RELEASE). The owner launches each app
 * the first time himself; only after that may the auto-release policy move any of the app's
 * releases. No record → the policy does nothing for the app, whatever its config says.
 *
 * Git-backed JSON under `state/first-launch/<app>.json`. Written once and never overwritten:
 * a second `record` call returns the existing record unchanged.
 */

/** The actor the auto-release policy writes on every transition it makes. */
export const AUTO_RELEASE_ACTOR = "auto-release";

export const FirstLaunchRecordSchema = z
  .object({
    app: z.string().min(1),
    /** The release the owner took live by hand. */
    release_id: z.string().min(1),
    /** Who recorded it (the owner's name, as given to `--by`). */
    recorded_by: z.string().min(1),
    recorded_at: z.string().datetime(),
  })
  .strict();

export type FirstLaunchRecord = z.infer<typeof FirstLaunchRecordSchema>;

export function firstLaunchPath(stateDir: string, app: string): string {
  return join(stateDir, "first-launch", `${app}.json`);
}

export function readFirstLaunch(stateDir: string, app: string): FirstLaunchRecord | null {
  const p = firstLaunchPath(stateDir, app);
  if (!existsSync(p)) return null;
  const record = FirstLaunchRecordSchema.parse(JSON.parse(readFileSync(p, "utf8")));
  // This record is what unlocks auto-release. One copied from another app's file is not evidence
  // that this app was ever launched by hand.
  if (record.app !== app) {
    throw new Error(`first-launch record ${p} belongs to app "${record.app}", expected "${app}"`);
  }
  return record;
}

/**
 * Record that `release` was the app's first launch, done by hand. Refuses unless the release
 * belongs to the app, has been `live`, and was never taken live by the auto-release policy.
 */
export function recordFirstLaunch(args: {
  stateDir: string;
  app: string;
  release: Release | null;
  by: string;
  now: () => string;
}): { created: boolean; record: FirstLaunchRecord } {
  const { stateDir, app, release, by, now } = args;
  const existing = readFirstLaunch(stateDir, app);
  if (existing) return { created: false, record: existing };

  if (!release) throw new Error("first-launch: no such release");
  if (release.app !== app) {
    throw new Error(`first-launch: release ${release.release_id} belongs to app "${release.app}", not "${app}"`);
  }
  const liveTransitions = release.transitions.filter((t) => t.to === "live");
  if (liveTransitions.length === 0) {
    throw new Error(`first-launch: release ${release.release_id} has never been live; launch it by hand first`);
  }
  if (liveTransitions.some((t) => t.by === AUTO_RELEASE_ACTOR)) {
    throw new Error(`first-launch: release ${release.release_id} was taken live by the auto-release policy, not by hand`);
  }
  if (by.trim() === "" || by === AUTO_RELEASE_ACTOR) {
    throw new Error("first-launch: --by must name the person who launched it");
  }

  const record = FirstLaunchRecordSchema.parse({
    app,
    release_id: release.release_id,
    recorded_by: by,
    recorded_at: now(),
  });
  const p = firstLaunchPath(stateDir, app);
  mkdirSync(dirname(p), { recursive: true });
  writeFileSync(p, JSON.stringify(record, null, 2) + "\n", "utf8");
  return { created: true, record };
}
