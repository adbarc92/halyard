import type { OrgConfig } from "../config/org-config.schema.js";
import type { SecretRef } from "../config/secret-ref.js";
import type { Launch } from "../contracts/launch.schema.js";
import type { Proposal } from "../contracts/proposal.schema.js";
import { proposeOnce } from "../coordinator/proposals.js";
import type { Backend } from "../coordinator/ports.js";
import type { Announcement } from "./announce-policy.js";
import { scopeKey } from "./announce-policy.js";
import { channelAction } from "./channels.js";
import type { ChannelDraft, Drafter } from "./drafter.js";
import type { Notifier } from "./notify.js";
import type { Publisher, PublishContext, PublishResult } from "./publishers.js";

/**
 * Fan a single announcement out across the launch's enabled channels. Owned channels
 * that pass the gate auto-publish; third-party channels stage a proposal into the
 * approval queue and push a notification to the mobile surface. The owned-vs-third-party
 * boundary (invariant #5) lives entirely in `channelAction` — this orchestrator just
 * routes on its verdict and never calls `deps.publisher` for a staged channel.
 *
 * A staged channel may additionally be forwarded to an optional `ReviewBridge` (e.g. an
 * `AudiencePublisher`, which holds every post for review). That happens only AFTER the local
 * proposal is staged, so the Halyard approval queue stays the source of truth.
 */
export interface ChannelOutcome {
  channel: string;
  action: "published" | "staged" | "skipped";
  detail?: string | undefined;
  proposal_id?: string | undefined;
  /** A skip that may succeed on a later pass (e.g. a channel temporarily missing from the
   *  org registry). It keeps the scope pending so the channel is retried, not dropped. A
   *  permanent skip (tier gate) and an already-announced no-op are NOT retryable. */
  retryable?: boolean | undefined;
}

export interface FanoutResult {
  launch_id: string;
  scope: string;
  outcomes: ChannelOutcome[];
  /** True when no channel was left in a retryable-skip state; the trigger marks the scope
   *  announced only then, so a transient failure doesn't permanently suppress a channel. */
  complete: boolean;
}

/**
 * `PublishContext` as handed to a `ReviewBridge`: `releaseId` is left out (rather than set to
 * `undefined`) when the announcement names no single release, so a bridge typed with a plain
 * `releaseId?: string` fits under `exactOptionalPropertyTypes`. Assignable to `PublishContext`.
 */
export interface ReviewContext {
  launchId: string;
  releaseId?: string;
  workItems: readonly string[];
}

/**
 * Optional sink for staged (third-party) drafts that holds them for human review instead of
 * posting them — e.g. `AudiencePublisher` (`publishMode: "review"`). It must never post
 * directly: invariant #5 still holds because the local Halyard proposal is always staged first.
 * `supportsChannel`, when present, limits which staged channels are forwarded. Any `Publisher`
 * satisfies this shape.
 */
export interface ReviewBridge {
  supportsChannel?(channel: string): boolean;
  publish(
    channel: string,
    draft: ChannelDraft,
    endpointRef: SecretRef,
    context?: ReviewContext,
  ): Promise<PublishResult>;
}

/** Endpoint reference handed to the review bridge; `AudiencePublisher` resolves its own URL. */
const REVIEW_BRIDGE_REF = "SECRET:AUDIENCE_INGEST_URL" as SecretRef;

export interface FanoutDeps {
  org: OrgConfig;
  enabledChannels: string[];
  drafter: Drafter;
  publisher: Publisher;
  /** Optional review sink for staged third-party channels (see `ReviewBridge`). */
  reviewBridge?: ReviewBridge;
  notifier: Notifier;
  voiceCanon: string[];
  backend: Backend;
  now: () => string;
  /** Per-(scope, channel) keys already announced — the replay guard. Each successful
   *  channel writes its key through immediately so a re-run never re-publishes/re-stages. */
  alreadyAnnounced: Set<string>;
  log?: (message: string) => void;
}

export async function fanOutAnnouncement(
  announcement: Announcement,
  launch: Launch,
  deps: FanoutDeps,
): Promise<FanoutResult> {
  const log = deps.log ?? (() => {});
  const outcomes: ChannelOutcome[] = [];
  const sk = scopeKey(announcement);
  const channelKey = (c: string) => `${sk}::${c}`;
  // Write a channel's key the instant it succeeds, so a crash (or a later channel throwing)
  // mid-fan-out never re-publishes/re-stages the channels that already fired on replay. The
  // scope-level key is written separately by the trigger once the whole fan-out completes.
  const markChannel = async (c: string): Promise<void> => {
    const key = channelKey(c);
    await deps.backend.ledger.markAnnounced(launch.launch_id, key);
    deps.alreadyAnnounced.add(key);
  };

  for (const channelName of deps.enabledChannels) {
    // Replay guard: this (scope, channel) already fired on a prior pass → no-op.
    if (deps.alreadyAnnounced.has(channelKey(channelName))) {
      outcomes.push({ channel: channelName, action: "skipped", detail: "already announced" });
      continue;
    }

    const channel = deps.org.channels[channelName];
    if (!channel) {
      // Config error that may be fixed → retryable; keeps the scope pending.
      outcomes.push({ channel: channelName, action: "skipped", detail: "not in org registry", retryable: true });
      continue;
    }

    const action = channelAction(channel, launch.tier);
    if (action.kind === "skip") {
      // Permanent (e.g. tier gate) — not retryable; doesn't block scope completion.
      outcomes.push({ channel: channelName, action: "skipped", detail: action.reason });
      continue;
    }

    // Isolate per-channel failures the way the reconcile engine isolates per-source: a drafter
    // or live-publisher throw (LLM hiccup, 5xx, timeout) becomes a RETRYABLE skip — the channel
    // isn't marked announced, the scope stays incomplete, and the sibling channels plus the rest
    // of the cycle (triage, rejections, self-heal) still run. The channel is retried next pass.
    try {
      const draft = await deps.drafter.draft({
        launch,
        channel: channelName,
        channelClass: channel.class,
        surface: announcement.surface,
        voiceCanon: deps.voiceCanon,
      });

      const publishContext: PublishContext = {
        launchId: launch.launch_id,
        releaseId: announcement.releaseId,
        workItems:
          announcement.workItems && announcement.workItems.length > 0
            ? announcement.workItems
            : (launch.work_items ?? []),
      };

      if (action.kind === "auto_publish") {
        // Reachable only for owned http channels (enforced by channelAction).
        if (channel.publish.type !== "http") {
          throw new Error(`internal: auto_publish for non-http channel ${channelName}`);
        }
        const result = await deps.publisher.publish(
          channelName,
          draft,
          channel.publish.endpoint_ref,
          publishContext,
        );
        await markChannel(channelName);
        outcomes.push({ channel: channelName, action: "published", detail: result.url });
        log(`[publicity] ${launch.launch_id}: auto-published ${channelName}`);
      } else {
        // Third-party (or any non-auto): stage a proposal + notify. NEVER auto-posted.
        const proposal = socialProposal(launch, channelName, announcement, draft.title, draft.body, deps.now());
        const { created, proposal: stored } = await proposeOnce(deps.backend.proposals, proposal);
        if (created) await deps.notifier.notify(stored);
        // Optional review bridge, only after the local proposal exists. It runs before the
        // channel is marked announced, so a bridge failure becomes a retryable skip; the replay
        // re-finds the same proposal (proposeOnce does not re-notify) and retries the bridge,
        // which dedupes on its own Idempotency-Key.
        const bridge = deps.reviewBridge;
        if (bridge && (!bridge.supportsChannel || bridge.supportsChannel(channelName))) {
          const reviewContext: ReviewContext = {
            launchId: publishContext.launchId,
            workItems: publishContext.workItems,
            ...(publishContext.releaseId !== undefined ? { releaseId: publishContext.releaseId } : {}),
          };
          await bridge.publish(channelName, draft, REVIEW_BRIDGE_REF, reviewContext);
          log(`[publicity] ${launch.launch_id}: forwarded ${channelName} to review bridge`);
        }
        await markChannel(channelName);
        outcomes.push({ channel: channelName, action: "staged", proposal_id: stored.proposal_id });
        log(`[publicity] ${launch.launch_id}: staged ${channelName} → ${stored.proposal_id}`);
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      outcomes.push({ channel: channelName, action: "skipped", detail: `failed: ${detail}`, retryable: true });
      log(`[publicity] ${launch.launch_id}: ${channelName} failed (retryable) — ${detail}`);
    }
  }

  const complete = !outcomes.some((o) => o.retryable === true);
  return { launch_id: launch.launch_id, scope: announcement.scope, outcomes, complete };
}

function socialProposal(
  launch: Launch,
  channel: string,
  announcement: Announcement,
  title: string,
  body: string,
  createdAt: string,
): Proposal {
  const scope = announcement.surface ?? "launch";
  return {
    proposal_id: `prop_post_${launch.launch_id}_${channel}_${scope}`,
    kind: "social_post",
    app: launch.app,
    launch_id: launch.launch_id,
    channel,
    ...(announcement.surface ? { surface: announcement.surface } : {}),
    title: `Post to ${channel}: ${title}`,
    body,
    status: "open",
    created_at: createdAt,
  };
}
