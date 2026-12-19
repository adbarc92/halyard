import type { SecretRef } from "../config/secret-ref.js";
import { fetchWithTimeout } from "../net.js";
import type { ChannelDraft } from "./drafter.js";
import type { PublishContext, PublishResult, Publisher } from "./publishers.js";

export interface AudiencePublisherOptions {
  /** The ingest endpoint (resolved from `SECRET:AUDIENCE_INGEST_URL`). */
  url: string;
  /** Bearer token (resolved from `SECRET:AUDIENCE_INGEST_TOKEN`). Never logged or returned. */
  token: string;
  fetchImpl?: typeof fetch;
  /**
   * Work item to tag the post with (`externalRef.workItemId`) when the release/launch carries
   * none, e.g. `"owner/repo#1"`. Ignored whenever the publish context has work items.
   */
  defaultWorkItem?: string;
  /**
   * Halyard channel name → audience platform name (e.g. `{ social_bsky: "bluesky" }`). When
   * provided, only mapped channels are sent, and an unmapped channel throws before any network
   * call. When omitted, the Halyard channel name is sent as the platform unchanged.
   */
  channelMap?: Record<string, string>;
}

/**
 * Publisher that hands an owned-channel draft to an audience ingest service, which holds it
 * for review (`publishMode: "review"`, `generate: false`) instead of posting it directly.
 *
 * The Idempotency-Key is `halyard:<releaseId|launchId>:<channel>`, so a replay of the same
 * release on the same channel dedupes even if the drafted title changes. A non-2xx response
 * throws with the status code only — never the response body or the token.
 *
 * Optional `channelMap` translates Halyard channel names to audience platform names (and
 * rejects unmapped channels before any request); optional `defaultWorkItem` fills
 * `externalRef.workItemId` when the release/launch has no work items. `supportsChannel` lets
 * the fan-out ask whether to forward a staged third-party channel (see `ReviewBridge`).
 */
/** Printable ASCII without whitespace/control chars — safe as an HTTP Bearer token value. */
const SAFE_TOKEN_RE = /^[\x21-\x7E]+$/;

function assertValidIngestUrl(rawUrl: string): void {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("audience publish failed: invalid AUDIENCE_INGEST_URL");
  }
  const isLoopback =
    parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLoopback)) {
    throw new Error("audience publish failed: AUDIENCE_INGEST_URL must use https://");
  }
}

export class AudiencePublisher implements Publisher {
  private readonly url: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;
  private readonly defaultWorkItem: string | undefined;
  private readonly channelMap: Readonly<Record<string, string>> | undefined;

  constructor(opts: AudiencePublisherOptions) {
    this.url = opts.url;
    this.token = opts.token;
    this.fetchImpl = opts.fetchImpl ?? fetch;
    // An empty string is treated as "not set" so it can never become an empty workItemId.
    this.defaultWorkItem = opts.defaultWorkItem || undefined;
    this.channelMap = opts.channelMap;
  }

  /**
   * Whether this publisher can send `channel`. Always true without a `channelMap`; with one,
   * true only for channels the map names as its own keys (inherited keys such as
   * `"constructor"` don't count).
   */
  supportsChannel(channel: string): boolean {
    if (!this.channelMap) return true;
    return Object.prototype.hasOwnProperty.call(this.channelMap, channel);
  }

  async publish(
    channel: string,
    draft: ChannelDraft,
    _endpointRef: SecretRef,
    context?: PublishContext,
  ): Promise<PublishResult> {
    assertValidIngestUrl(this.url);
    if (!SAFE_TOKEN_RE.test(this.token)) {
      throw new Error(`audience publish to ${channel} failed: invalid AUDIENCE_INGEST_TOKEN format`);
    }

    // Resolve the audience platform before any network call, so an unmapped channel fails
    // cleanly (the message names the Halyard channel only, never the URL or token).
    let platform = channel;
    if (this.channelMap) {
      const mapped = this.supportsChannel(channel) ? this.channelMap[channel] : undefined;
      if (typeof mapped !== "string" || mapped.length === 0) {
        throw new Error(`audience publish to ${channel} failed: unmapped channel (not in channelMap)`);
      }
      platform = mapped;
    }

    const idempScope = context?.releaseId ?? context?.launchId ?? "unknown";
    const workItems = context?.workItems ?? [];
    const workItemId = workItems.length > 0 ? workItems[0] : this.defaultWorkItem;

    let text = draft.title ? `${draft.title}\n\n${draft.body}` : draft.body;
    if (workItems.length > 1) text += `\n\nWork items: ${workItems.join(", ")}`;

    let res: Response;
    try {
      res = await fetchWithTimeout(this.fetchImpl, this.url, {
        method: "POST",
        redirect: "error",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.token}`,
          "idempotency-key": `halyard:${idempScope}:${channel}`,
        },
        body: JSON.stringify({
          text,
          platforms: [platform],
          publishMode: "review",
          generate: false,
          externalRef: {
            source: "halyard",
            ...(workItemId !== undefined ? { workItemId } : {}),
            ...(context?.releaseId !== undefined ? { releaseId: context.releaseId } : {}),
          },
        }),
      });
    } catch {
      // Never rethrow raw fetch/Headers errors, which can echo a malformed URL or token into logs.
      throw new Error(`audience publish to ${channel} failed: network error`);
    }
    if (!res.ok) {
      throw new Error(`audience publish to ${channel} failed: ${res.status}`);
    }
    const body = (await res.json().catch(() => ({}))) as { url?: unknown };
    return { url: typeof body.url === "string" ? body.url : undefined, target: "audience" };
  }
}
