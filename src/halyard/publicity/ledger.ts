import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";

/**
 * Per-launch publicity ledger: which announcement scopes have already fired. This is
 * what makes the publicity trigger idempotent across reconcile passes — a surface (or a
 * launch) is announced exactly once.
 */
const LedgerSchema = z.object({ launch_id: z.string(), announced: z.array(z.string()) });

function ledgerPath(stateDir: string, launchId: string): string {
  return join(stateDir, "publicity", "ledgers", `${launchId}.json`);
}

export function readAnnounced(stateDir: string, launchId: string): Set<string> {
  const path = ledgerPath(stateDir, launchId);
  if (!existsSync(path)) return new Set();
  // Validate rather than cast: a ledger with no `announced` list would otherwise read as "nothing
  // announced yet" and publish everything a second time. A damaged ledger must stop, not re-post.
  const ledger = LedgerSchema.parse(JSON.parse(readFileSync(path, "utf8")));
  if (ledger.launch_id !== launchId) {
    throw new Error(`publicity ledger ${path} holds launch_id "${ledger.launch_id}", expected "${launchId}"`);
  }
  return new Set(ledger.announced);
}

export function markAnnounced(stateDir: string, launchId: string, scopeKey: string): void {
  const announced = readAnnounced(stateDir, launchId);
  if (announced.has(scopeKey)) return;
  announced.add(scopeKey);
  const path = ledgerPath(stateDir, launchId);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(
    path,
    JSON.stringify({ launch_id: launchId, announced: [...announced] }, null, 2) + "\n",
    "utf8",
  );
}
