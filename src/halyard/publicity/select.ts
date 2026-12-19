import type { OrgConfig } from "../config/org-config.schema.js";
import { tryResolveSecret } from "../secrets/resolve.js";
import { getEntitlement } from "../licensing/index.js";
import { AnthropicDrafter } from "./anthropic-drafter.js";
import { TemplateDrafter } from "./template-drafter.js";
import type { Drafter } from "./drafter.js";
import { FilePublisher, HttpPublisher } from "./publishers.js";
import { AudiencePublisher } from "./audience.js";
import type { SecretRef } from "../config/secret-ref.js";
import type { Publisher } from "./publishers.js";
import { FileNotifier, WebhookNotifier } from "./notify.js";
import type { Notifier } from "./notify.js";

/**
 * The explicit arm switch for owned-channel auto-publishing (decision 0002; rulings shortlist #29:
 * "require an explicit arm switch before any owned channel"). Publishing is armed only when this
 * env var is exactly "1". Neither `HALYARD_LIVE_PUBLISH` nor a resolvable endpoint secret
 * (`BLOG_PUBLISH_URL`, `EMAIL_SEND_URL`) arms it on its own, so pasting a secret never silently
 * starts the reconcile cron publishing. Setting it is the owner's switch-on; nothing in this
 * repository sets it.
 */
export const PUBLISH_ARM_ENV = "HALYARD_PUBLISH_ARMED";

export function isPublishArmed(): boolean {
  return process.env[PUBLISH_ARM_ENV] === "1";
}

/**
 * Select the publicity publisher from org config — single source of truth shared by the
 * CLI reconcile and future web consumers (do not fork this):
 *
 *   - `AudiencePublisher` when BOTH `AUDIENCE_INGEST_URL` and `AUDIENCE_INGEST_TOKEN` resolve to
 *     non-empty values. The ingest service holds every post for review (`publishMode: "review"`),
 *     so this path does not need the arm switch. If either is unset, selection falls through to
 *     the rules below unchanged;
 *   - `HttpPublisher` only when publishing is ARMED (`HALYARD_PUBLISH_ARMED=1`) AND either
 *     `HALYARD_LIVE_PUBLISH` is exactly "1" (back-compat env override) or at least one channel declares
 *     `publish.type === "http"` with a resolvable `endpoint_ref` token;
 *   - `FilePublisher` otherwise (offline / credential-free default), including whenever the arm
 *     switch is off, however many secrets resolve.
 *
 * A channel with an un-resolvable endpoint token simply falls through — callers stay
 * online-optional and never crash on an absent credential (invariant #4: token resolved at
 * runtime, never logged).
 *
 * Invariant #5: the `HttpPublisher` is used only for owned auto-publish channels; the schema
 * already enforces that `class: third_party` cannot pair with `gate: auto`, so a third-party
 * channel with a manual publish target never reaches this path.
 */
export function makePublisher(
  org: OrgConfig,
  stateDir: string,
  now: () => string,
): Publisher {
  const audienceUrl = tryResolveSecret("SECRET:AUDIENCE_INGEST_URL" as SecretRef);
  const audienceToken = tryResolveSecret("SECRET:AUDIENCE_INGEST_TOKEN" as SecretRef);
  if (audienceUrl && audienceToken) return new AudiencePublisher({ url: audienceUrl, token: audienceToken });

  const wantsLive =
    process.env.HALYARD_LIVE_PUBLISH === "1" ||
    Object.values(org.channels).some(
      (channel) => channel.publish.type === "http" && Boolean(tryResolveSecret(channel.publish.endpoint_ref)),
    );

  if (!wantsLive) return new FilePublisher(stateDir, now);
  if (isPublishArmed()) return new HttpPublisher();
  // Say why nothing goes out, without naming any secret value.
  console.error(`[publicity] owned-channel publishing is not armed (${PUBLISH_ARM_ENV} is not "1"); writing local records only`);
  return new FilePublisher(stateDir, now);
}

/**
 * Select the notifier from org config — single source of truth for the approval-surface
 * choice:
 *
 *   - `WebhookNotifier` when the `notifications.approval_channel_ref` token resolves;
 *   - `FileNotifier` otherwise (offline / credential-free default).
 */
export function makeNotifier(
  org: OrgConfig,
  stateDir: string,
  now: () => string,
): Notifier {
  const approvalRef = org.notifications.approval_channel_ref;
  return tryResolveSecret(approvalRef)
    ? new WebhookNotifier(approvalRef)
    : new FileNotifier(stateDir, now);
}

/**
 * Select the publicity drafter from org config — single source of truth for the drafter
 * choice:
 *
 *   - `AnthropicDrafter` when the `drafting.api_key_ref` token resolves AND the `ai-agents`
 *     Pro feature is entitled;
 *   - `TemplateDrafter` otherwise (deterministic, no-API default).
 *
 * Mirrors `chooseDrafter` in cli.ts exactly (same diagnostics for the non-Pro path).
 */
export function makeDrafter(org: OrgConfig): Drafter {
  const apiKey = tryResolveSecret(org.drafting.api_key_ref);
  if (apiKey && getEntitlement().has("ai-agents")) return new AnthropicDrafter(org.drafting.model, apiKey);
  if (apiKey) console.error("[publicity] AI drafting is a Halyard Pro feature; using the deterministic template");
  else console.error("[publicity] ANTHROPIC_API_KEY not set; drafting with the deterministic template");
  return new TemplateDrafter();
}
