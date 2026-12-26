import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { findUnencodedFile, isStateFileStem, stateFileStem } from "../coordinator/state-file.js";

/**
 * The voice canon (M8): the accreting corpus of APPROVED posts that is the brand-voice
 * moat. When a third-party draft is approved, its final copy is appended here; the
 * drafter reads it back on the next launch. Closing this loop is what makes successive
 * drafts stop reading like generic AI launch copy.
 */
export interface CanonEntry {
  id: string;
  channel?: string | undefined;
  text: string;
  approvedAt: string;
}

export function canonEntryPath(canonDir: string, id: string): string {
  return join(canonDir, `${stateFileStem(id)}.md`);
}

/**
 * Whether `id` has an entry under the unencoded name used before `stateFileStem` (`canon_50%.md`).
 * An entry does not record its id, so a name that could also be another id's encoded one
 * (`a%2Fb.md`, or `a%2fb.md` on a case-insensitive filesystem, from `a/b`) does not count: a
 * repeated entry is better than a dropped one. Nor does a file in a subdirectory, which is not a
 * flat canon entry.
 */
function hasUnencodedEntry(canonDir: string, id: string): boolean {
  const canonicalUpperEscapes = id.replace(/%[0-9a-fA-F]{2}/g, (m) => m.toUpperCase());
  return (
    !id.includes("/") &&
    !isStateFileStem(id) &&
    !isStateFileStem(canonicalUpperEscapes) &&
    findUnencodedFile(canonDir, id, ".md") !== null
  );
}

/** Append an approved post to the canon. Idempotent on the entry id. */
export function appendToCanon(canonDir: string, entry: CanonEntry): boolean {
  const path = canonEntryPath(canonDir, entry.id);
  if (existsSync(path) || hasUnencodedEntry(canonDir, entry.id)) return false;
  mkdirSync(canonDir, { recursive: true });
  const header = `<!-- approved post${entry.channel ? ` · ${entry.channel}` : ""} · ${entry.approvedAt} -->\n`;
  writeFileSync(path, header + entry.text.trim() + "\n", "utf8");
  return true;
}
