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
}

/**
 * Publisher that hands an owned-channel draft to an audience ingest service, which holds it
 * for review (`publishMode: "review"`, `generate: false`) instead of posting it directly.
 *
 * The Idempotency-Key is `halyard:<releaseId|launchId>:<channel>`, so a replay of the same
 * release on the same channel dedupes even if the drafted title changes. A non-2xx response
 * throws with the status code only — never the response body or the token.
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

  constructor(opts: AudiencePublisherOptions) {
    this.url = opts.url;
    this.token = opts.token;
    this.fetchImpl = opts.fetchImpl ?? fetch;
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

    const idempScope = context?.releaseId ?? context?.launchId ?? "unknown";
    const workItems = context?.workItems ?? [];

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
          platforms: [channel],
          publishMode: "review",
          generate: false,
          externalRef: {
            source: "halyard",
            ...(workItems.length > 0 ? { workItemId: workItems[0] } : {}),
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
