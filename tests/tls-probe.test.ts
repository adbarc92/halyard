// tests/tls-probe.test.ts — frozen oracle for PQC Step C (negotiated TLS group reporting).
import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import {
  isHybridPqcGroup,
  probeTlsEndpoint,
  type TlsConnector,
  type TlsProbeSocket,
} from "../src/halyard/index.js";

function makeFakeSocket(opts: {
  protocol?: string | null;
  cipher?: { name: string } | undefined;
  ephemeral?: { type?: string; name?: string; size?: number } | Record<string, never>;
  emitError?: Error;
}): TlsProbeSocket {
  const ee = new EventEmitter();
  let destroyed = false;
  const sock: TlsProbeSocket = Object.assign(ee, {
    getProtocol: () => opts.protocol ?? "TLSv1.3",
    getCipher: () => opts.cipher ?? { name: "TLS_AES_256_GCM_SHA384" },
    getEphemeralKeyInfo: () => opts.ephemeral ?? {},
    destroy: vi.fn(() => {
      destroyed = true;
    }),
    get destroyed() {
      return destroyed;
    },
  });
  queueMicrotask(() => {
    if (opts.emitError) ee.emit("error", opts.emitError);
    else ee.emit("secureConnect");
  });
  return sock;
}

describe("isHybridPqcGroup", () => {
  it("recognizes NIST ML-KEM hybrid TLS groups and rejects classical groups", () => {
    expect(isHybridPqcGroup("X25519MLKEM768")).toBe(true);
    expect(isHybridPqcGroup("SecP256r1MLKEM768")).toBe(true);
    expect(isHybridPqcGroup("SecP384r1MLKEM1024")).toBe(true);
    expect(isHybridPqcGroup("X25519Kyber768Draft00")).toBe(true);
    expect(isHybridPqcGroup("X25519")).toBe(false);
    expect(isHybridPqcGroup("prime256v1")).toBe(false);
    expect(isHybridPqcGroup("P-256")).toBe(false);
    expect(isHybridPqcGroup(undefined)).toBe(false);
    expect(isHybridPqcGroup("")).toBe(false);
  });
});

describe("probeTlsEndpoint", () => {
  it("reports hybridPqc: true when the negotiated ephemeral key info names X25519MLKEM768", async () => {
    let seenOpts: { host: string; port: number; servername: string } | undefined;
    const sock = makeFakeSocket({
      protocol: "TLSv1.3",
      cipher: { name: "TLS_AES_256_GCM_SHA384" },
      ephemeral: { type: "ECDH", name: "X25519MLKEM768", size: 1216 },
    });
    const connect: TlsConnector = (opts) => {
      seenOpts = opts;
      return sock;
    };

    const res = await probeTlsEndpoint("https://api.flags.example.com/v1/flags?secret=should_never_appear", {
      connect,
    });

    expect(seenOpts).toEqual({
      host: "api.flags.example.com",
      port: 443,
      servername: "api.flags.example.com",
    });
    expect(res).toEqual({
      ok: true,
      host: "api.flags.example.com",
      port: 443,
      protocol: "TLSv1.3",
      cipher: "TLS_AES_256_GCM_SHA384",
      group: "X25519MLKEM768",
      hybridPqc: true,
    });
    expect(JSON.stringify(res)).not.toContain("should_never_appear");
    expect(sock.destroy).toHaveBeenCalled();
  });

  it("reports hybridPqc: false for a classical X25519 handshake and supports custom ports", async () => {
    const sock = makeFakeSocket({
      protocol: "TLSv1.3",
      cipher: { name: "TLS_AES_128_GCM_SHA256" },
      ephemeral: { type: "ECDH", name: "X25519", size: 253 },
    });
    const res = await probeTlsEndpoint("https://flags.internal.example:8443/health", {
      connect: () => sock,
    });

    expect(res.ok).toBe(true);
    expect(res.port).toBe(8443);
    expect(res.group).toBe("X25519");
    expect(res.hybridPqc).toBe(false);
  });

  it("fails cleanly on non-https URLs without opening a socket", async () => {
    const connect = vi.fn();
    const res = await probeTlsEndpoint("http://localhost:8080/flags", { connect });
    expect(connect).not.toHaveBeenCalled();
    expect(res.ok).toBe(false);
    expect(res.error).toMatch(/https/i);
  });

  it("captures socket errors cleanly and destroys the socket", async () => {
    const sock = makeFakeSocket({ emitError: new Error("ECONNREFUSED") });
    const res = await probeTlsEndpoint("https://unreachable.example.test", {
      connect: () => sock,
    });
    expect(res.ok).toBe(false);
    expect(res.error).toContain("ECONNREFUSED");
    expect(sock.destroy).toHaveBeenCalled();
  });
});
