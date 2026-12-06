import type { Release } from "../../contracts/release.schema.js";
import type { FlagClient } from "../../flags/types.js";
import type { ReconcileSource } from "../reconcile.js";

/**
 * True when a release's build is out but dark: iOS (and production Android) rest at
 * shipped_dark (post-review); web, desktop, and non-production Android have no store review gate
 * so they rest at uploaded.
 *
 * Production-track Android is the exception: it goes through a Play review poll (the mirror of
 * the iOS ASC poll) before shipped_dark, so it must NOT rest at uploaded — otherwise an early flag
 * flip would shortcut it straight to live, bypassing review. play_track is absent on
 * legacy/non-Android records, and `undefined !== "production"` correctly treats those as resting.
 *
 * Shared by the flag poll and the auto-release policy (do not fork this).
 */
export function isDarkAtRest(release: Pick<Release, "state" | "surface" | "external_refs">): boolean {
  return (
    release.state === "shipped_dark" ||
    ((release.surface === "web" ||
      release.surface === "desktop" ||
      (release.surface === "android" && release.external_refs?.play_track !== "production")) &&
      release.state === "uploaded")
  );
}

/**
 * Flag poll (M4): the launch moment. The coordinator projects flag truth into state —
 * when a build that shipped dark has its flag flipped ON, the feature exists for users,
 * so the release goes `live` (publicity fires here at M5). Flipping the flag back OFF on
 * a live release is the only rollback mobile gives you → `rolled_back`.
 *
 * The flag flip itself is always a human action (`halyard flip`); this source only
 * *observes* the resulting truth and reconciles it — never flips anything.
 *
 * A re-flip ON after a rollback returns the release to `live`. Publicity does NOT
 * re-announce: M5's per-launch announce ledger has already recorded the scope, so a
 * re-enabled feature won't re-fire the fan-out.
 */
export function flagPollSource(client: FlagClient): ReconcileSource {
  // States from which flag ON projects to `live`: a dark build at rest (above); rolled_back, the
  // post-rollback resting state; and `staged` (auto-release), which keeps the flag OFF — the flag
  // is still truth there, so a human flip ON mid-rollout projects `live`.
  const isAtRest = (release: Pick<Release, "state" | "surface" | "external_refs">) =>
    isDarkAtRest(release) || release.state === "staged" || release.state === "rolled_back";

  return {
    name: "flag-poll",
    appliesTo: (release) =>
      release.flag !== null && (isAtRest(release) || release.state === "live"),
    poll: async (release, ctx) => {
      const flagKey = release.flag!;
      const state = await client.getState(flagKey);
      ctx.log(`[flag] ${release.release_id}: ${flagKey}=${state}`);

      if (isAtRest(release) && state === "on") {
        return [{ to: "live", by: "flag-poll", externalRefs: { flag_state: "on" } }];
      }
      if (release.state === "live" && state === "off") {
        return [{ to: "rolled_back", by: "flag-poll", externalRefs: { flag_state: "off" } }];
      }
      return [];
    },
  };
}
