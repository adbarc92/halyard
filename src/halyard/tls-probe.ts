/**
 * Negotiated TLS group probe (PQC Step C, docs/PQC.md). Opens one TLS handshake to an HTTPS
 * endpoint and reports the protocol, cipher and key-exchange group the server picked, so the live
 * smoke output shows whether a provider actually negotiates a hybrid post-quantum group
 * (`X25519MLKEM768` and friends) rather than assuming it from the client's Node/OpenSSL version.
 *
 * Only the host and port ever appear in the result: never the URL path, query or credentials.
 */
import { connect as tlsConnect } from "node:tls";

/** True for hybrid ML-KEM (or pre-standard Kyber) TLS key-exchange groups. */
export function isHybridPqcGroup(group: string | undefined): boolean {
  return typeof group === "string" && /mlkem|kyber/i.test(group);
}

/** The slice of `tls.TLSSocket` the probe uses; injectable for tests. */
export interface TlsProbeSocket {
  on(event: string, listener: (...args: unknown[]) => void): unknown;
  once(event: string, listener: (...args: unknown[]) => void): unknown;
  destroy(): unknown;
  getProtocol(): string | null;
  getCipher(): { name: string } | undefined;
  getEphemeralKeyInfo(): object | null;
}

export type TlsConnector = (opts: { host: string; port: number; servername: string }) => TlsProbeSocket;

export interface TlsProbeResult {
  ok: boolean;
  host: string;
  port: number;
  protocol?: string | undefined;
  cipher?: string | undefined;
  group?: string | undefined;
  hybridPqc?: boolean | undefined;
  error?: string | undefined;
}

const defaultConnector: TlsConnector = ({ host, port, servername }) =>
  tlsConnect({ host, port, servername, rejectUnauthorized: true });

function groupOf(eph: object | null): string | undefined {
  if (eph && "name" in eph && typeof eph.name === "string" && eph.name) return eph.name;
  if (eph && "type" in eph && typeof eph.type === "string" && eph.type) return eph.type;
  return undefined;
}

export function probeTlsEndpoint(
  rawUrl: string,
  opts: { timeoutMs?: number; connect?: TlsConnector } = {},
): Promise<TlsProbeResult> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return Promise.resolve({ ok: false, host: "", port: 443, error: "TLS probe requires an https:// URL" });
  }
  // URL.hostname keeps IPv6 brackets; tls.connect wants the bare address.
  const host = url.hostname.replace(/^\[(.*)\]$/, "$1");
  const port = url.port ? Number(url.port) : 443;
  if (url.protocol !== "https:" || !host) {
    return Promise.resolve({ ok: false, host, port, error: "TLS probe requires an https:// URL" });
  }

  const timeoutMs = opts.timeoutMs ?? 10_000;
  const connect = opts.connect ?? defaultConnector;

  return new Promise<TlsProbeResult>((resolvePromise) => {
    let settled = false;
    let socket: TlsProbeSocket | undefined;

    // Only ever called after `timer` below is initialised.
    const finish = (result: TlsProbeResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket?.destroy();
      resolvePromise(result);
    };

    const timer = setTimeout(() => {
      finish({ ok: false, host, port, error: `TLS handshake timed out after ${timeoutMs} ms` });
    }, timeoutMs);

    try {
      socket = connect({ host, port, servername: host });
    } catch (err) {
      finish({ ok: false, host, port, error: err instanceof Error ? err.message : String(err) });
      return;
    }

    const sock = socket;
    sock.once("secureConnect", () => {
      const protocol = sock.getProtocol() ?? undefined;
      const cipher = sock.getCipher()?.name;
      const group = groupOf(sock.getEphemeralKeyInfo());
      finish({ ok: true, host, port, protocol, cipher, group, hybridPqc: isHybridPqcGroup(group) });
    });
    sock.on("error", (err: unknown) => {
      finish({ ok: false, host, port, error: err instanceof Error ? err.message : String(err) });
    });
  });
}
