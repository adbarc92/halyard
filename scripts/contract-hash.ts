/**
 * Deterministic SHA-256 fingerprint of the `halyard status` row contract (issue #9).
 *
 * Line endings are normalised to LF before hashing so a Windows checkout (CRLF) and
 * Linux/macOS CI (LF) produce the identical digest.
 *
 * Usage: `tsx scripts/contract-hash.ts [path]` — prints the 64-char lowercase hex digest.
 */
import { createHash } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

export const DEFAULT_STATUS_CONTRACT_PATH: string = resolve(
  here,
  "..",
  "tests",
  "contracts",
  "status-row.contract.json",
);

export function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

export function hashContractText(text: string): string {
  return createHash("sha256").update(normalizeLineEndings(text), "utf8").digest("hex");
}

export function hashContractFile(filePath: string = DEFAULT_STATUS_CONTRACT_PATH): string {
  return hashContractText(readFileSync(filePath, "utf8"));
}

function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  const arg = process.argv[2];
  const target = arg ? resolve(arg) : DEFAULT_STATUS_CONTRACT_PATH;
  console.log(hashContractFile(target));
}
