import { createHash, randomUUID } from "node:crypto";
import { mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { SecretRef } from "../config/secret-ref.js";
import { fetchWithTimeout } from "../net.js";
import type { ChannelDraft } from "./drafter.js";
import type { PublishContext, PublishResult, Publisher } from "./publishers.js";

export interface AudiencePublisherOptions {
  /**
   * The ingest endpoint (resolved from `SECRET:AUDIENCE_INGEST_URL`). Optional only when
   * `spoolDir` is set: without it, every post is written to the spool and nothing is sent.
   */
  url?: string;
  /**
   * Bearer token (resolved from `SECRET:AUDIENCE_INGEST_TOKEN`). Never logged, returned or
   * spooled. Optional only when `spoolDir` is set and `url` is not.
   */
  token?: string;
  /**
   * Local directory for review cards, one JSON file per release + channel; created on first
   * write. Must be a local path: UNC shares are rejected.
   */
  spoolDir?: string;
  /**
   * With both `url` and `spoolDir` set, write a card instead of throwing when the request fails
   * at the network level (service down, timeout). A non-2xx response still throws.
   */
  fallbackToSpool?: boolean;
  fetchImpl?: typeof fetch;
  /**
   * Work item to tag the post with (`externalRef.workItemId`) when the release/launch carries
   * none, e.g. `"owner/repo#1"`. Ignored whenever the publish context has work items.
   */
  defaultWorkItem?: string;
  /**
   * Halyard channel name → audience platform name (e.g. `{ social_bsky: "bluesky" }`). When
   * provided, only mapped channels are sent, and an unmapped channel throws before any network
   * call or spool write. When omitted, the Halyard channel name is sent as the platform unchanged.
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
 * With `spoolDir` set, the same review-only post can be written to disk as an
 * `audience.outbound_spool.v1` card, so no ingest service has to be running: always when `url`
 * is unset, or only after a network failure with `fallbackToSpool`. The card's file name is
 * derived from the Idempotency-Key, so a replay overwrites it instead of adding a second one.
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

/** Reject a blank spool directory or a UNC share before anything is written. */
function assertValidSpoolDir(spoolDir: string): void {
  if (spoolDir.length === 0) {
    throw new Error("audience publish failed: spoolDir must be a non-empty path");
  }
  // `resolve` also catches `//server/share`, which Windows treats as the same UNC path.
  if (spoolDir.startsWith("\\\\") || resolve(spoolDir).startsWith("\\\\")) {
    throw new Error("audience publish failed: spoolDir must be a local path, not a UNC share");
  }
}

export class AudiencePublisher implements Publisher {
  private readonly url: string | undefined;
  private readonly token: string | undefined;
  private readonly spoolDir: string | undefined;
  private readonly fallbackToSpool: boolean;
  private readonly fetchImpl: typeof fetch;
  private readonly defaultWorkItem: string | undefined;
  private readonly channelMap: Readonly<Record<string, string>> | undefined;

  constructor(opts: AudiencePublisherOptions) {
    this.url = opts.url;
    this.token = opts.token;
    // Trimmed once here, so the path that gets validated is the path that gets written to.
    this.spoolDir = opts.spoolDir?.trim();
    this.fallbackToSpool = opts.fallbackToSpool ?? false;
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

  /** `context` is looser than `Publisher` asks for: a direct caller may have no launch id. */
  async publish(
    channel: string,
    draft: ChannelDraft,
    _endpointRef: SecretRef,
    context?: Partial<PublishContext>,
  ): Promise<PublishResult> {
    if (this.spoolDir !== undefined) assertValidSpoolDir(this.spoolDir);

    // Resolve the audience platform before any network call or spool write, so an unmapped channel
    // fails cleanly (the message names the Halyard channel only, never the URL or token).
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

    const idempotencyKey = `halyard:${idempScope}:${channel}`;
    if (!/^[\x20-\x7E]+$/.test(idempotencyKey) || idempotencyKey.trim() !== idempotencyKey) {
      throw new Error(`audience publish to ${channel} failed: invalid Idempotency-Key format`);
    }
    const externalRef = {
      source: "halyard",
      ...(workItemId !== undefined ? { workItemId } : {}),
      ...(context?.releaseId !== undefined ? { releaseId: context.releaseId } : {}),
    };
    // Shared by the request body and the spool card, so both are equally review-only.
    const post = {
      text,
      platforms: [platform],
      publishMode: "review",
      generate: false,
      externalRef,
    };

    const writeSpoolCard = (spoolDir: string): PublishResult => {
      const resolvedDir = resolve(spoolDir);
      mkdirSync(resolvedDir, { recursive: true });
      const fileSlug = createHash("sha256")
        .update(idempotencyKey, "utf8")
        .digest("hex")
        .slice(0, 24);
      const cardId = `halyard-${fileSlug}`;
      const contentSha256 = createHash("sha256").update(text, "utf8").digest("hex");
      const targetPath = join(resolvedDir, `${cardId}.json`);
      const tmpPath = join(resolvedDir, `.${cardId}.${randomUUID()}.tmp`);
      // Never add the URL or token here: cards are plain files.
      const card = {
        schema: "audience.outbound_spool.v1",
        cardId,
        idempotencyKey,
        contentSha256,
        ...post,
      };
      // Exclusive temp file + rename, so concurrent threads never collide or expose a half-written card.
      try {
        writeFileSync(tmpPath, JSON.stringify(card, null, 2) + "\n", { encoding: "utf8", flag: "wx" });
        renameSync(tmpPath, targetPath);
      } catch (err) {
        try {
          unlinkSync(tmpPath);
        } catch {
          // ignore missing temp file
        }
        throw err;
      }
      return { target: "audience" };
    };

    if (this.spoolDir && !this.url) return writeSpoolCard(this.spoolDir);

    const url = this.url ?? "";
    const token = this.token ?? "";
    assertValidIngestUrl(url);
    if (!SAFE_TOKEN_RE.test(token)) {
      throw new Error(`audience publish to ${channel} failed: invalid AUDIENCE_INGEST_TOKEN format`);
    }

    // Atlas gate publicity-safety.G1 requires redirect: "error" and requires this catch to do
    // nothing but throw the sanitized error, so the spool fallback is decided by the caller below.
    let redirectRejected = false;
    const isRedirectAbort = (err: unknown): boolean => {
      if (!(err instanceof Error)) return false;
      const cause = (err as { cause?: unknown }).cause;
      const causeMsg = cause instanceof Error ? cause.message : String(cause ?? "");
      return /redirect/i.test(`${err.message} ${causeMsg}`);
    };
    const baseFetch = this.fetchImpl ?? fetch;
    const guardedFetch: typeof fetch = async (input, init) => {
      try {
        return await baseFetch(input, init);
      } catch (err) {
        if (isRedirectAbort(err)) redirectRejected = true;
        throw err;
      }
    };
    const postToIngest = async (): Promise<Response> => {
      try {
        return await fetchWithTimeout(guardedFetch, url, {
          method: "POST",
          redirect: "error",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${token}`,
            "idempotency-key": idempotencyKey,
          },
          body: JSON.stringify(post),
        });
      } catch {
        // Never rethrow raw fetch/Headers errors; they can echo a malformed URL or token into logs.
        throw new Error(`audience publish to ${channel} failed: network error`);
      }
    };

    let res: Response;
    try {
      res = await postToIngest();
    } catch (networkError) {
      if (!redirectRejected && this.spoolDir && this.fallbackToSpool) return writeSpoolCard(this.spoolDir);
      throw networkError;
    }
    if (!res.ok) {
      throw new Error(`audience publish to ${channel} failed: ${res.status}`);
    }
    const body = (await res.json().catch(() => ({}))) as { url?: unknown };
    return { url: typeof body.url === "string" ? body.url : undefined, target: "audience" };
  }
}
