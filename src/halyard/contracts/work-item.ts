import { z } from "zod";

/**
 * A work-item reference: the issue a release or launch ships. The canonical form is
 * `owner/repo#N`; one optional alias may follow after a space, e.g.
 * `owner/repo#12 tt:79543641f61630ca`. The canonical part is the identity — two refs with the
 * same `owner/repo#N` are the same work item, whatever alias either carries.
 */
const CANONICAL = "[A-Za-z0-9][A-Za-z0-9-]*/[A-Za-z0-9._-]+#[1-9][0-9]*";
const WORK_ITEM_RE = new RegExp(`^${CANONICAL}(?: \\S+)?$`);

export const WorkItemSchema = z
  .string()
  .regex(WORK_ITEM_RE, 'work item must look like "owner/repo#N", optionally followed by one alias');

/** Trim and collapse inner whitespace, then validate. Throws on a malformed ref. */
export function parseWorkItem(raw: string): string {
  const normalized = raw.trim().split(/\s+/).join(" ");
  if (!WORK_ITEM_RE.test(normalized)) {
    throw new Error(
      `--work-item must be "owner/repo#N" with an optional alias after a space, got '${raw}'`,
    );
  }
  return normalized;
}

/** The identity of a work item: its `owner/repo#N` part, lowercased (GitHub names are case-insensitive). */
export function workItemKey(ref: string): string {
  return (ref.split(" ")[0] ?? ref).toLowerCase();
}

/**
 * Append `incoming` to `existing`, skipping any ref whose work item is already present. Order
 * is first appearance; the first form seen (with or without an alias) is the one kept.
 */
export function mergeWorkItems(existing: readonly string[], incoming: readonly string[]): string[] {
  const seen = new Set(existing.map(workItemKey));
  const merged = [...existing];
  for (const ref of incoming) {
    const key = workItemKey(ref);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(ref);
  }
  return merged;
}
