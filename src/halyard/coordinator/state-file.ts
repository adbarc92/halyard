import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * One id → one flat file name. Proposal ids embed text from upstream feeds (a Renovate update id
 * like `@types/node`, a calendar deadline id), so an id used raw as a file name could:
 *   - contain `/` or `\`: the record lands in a subdirectory the queue listing never reads, or
 *     (with `..`) outside the state directory altogether;
 *   - contain `:` on Windows: the record is written to an alternate data stream, invisible to git;
 *   - contain `* ? " < > |`: the write fails on Windows only.
 *
 * Those characters are percent-encoded (and `%` itself, so two ids never share a name). Every
 * other id maps to itself, so its file keeps its name. Files written before the encoding, for ids
 * it does change, are found by `findStateFile` and renamed by the next `writeStateFile`.
 */
export function stateFileStem(id: string): string {
  return id.replace(
    /[%/\\:*?"<>|]|\p{Cc}/gu,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`,
  );
}

/** Where `id`'s record belongs in `dir`. */
export function stateFilePath(dir: string, id: string): string {
  return join(dir, `${stateFileStem(id)}.json`);
}

/** Characters that kept a raw id from naming an ordinary file directly inside its directory. */
const NOT_A_RAW_NAME = process.platform === "win32" ? /[/\\:*?"<>|]|\p{Cc}/u : /[/\\]|\p{Cc}/u;

/** The id recorded inside a state file. Throws on a damaged file: it cannot be attributed. */
function recordedId(path: string): string {
  const record = JSON.parse(readFileSync(path, "utf8")) as { proposal_id?: unknown } | null;
  if (typeof record?.proposal_id !== "string") throw new Error(`state file ${path} has no proposal_id`);
  return record.proposal_id;
}

/**
 * The existing file that holds `id`'s record, or `null`. Falls back to the unencoded name used
 * before `stateFileStem`. Read-only.
 *
 * Names containing `%` are ambiguous: `a%2Fb.json` is the encoded name of `a/b` and the old raw
 * name of `a%2Fb`. For those, the id recorded inside the file decides whose it is.
 */
export function findStateFile(dir: string, id: string): string | null {
  const encoded = stateFilePath(dir, id);
  if (stateFileStem(id) === id) return existsSync(encoded) ? encoded : null; // no `%`: unambiguous
  if (existsSync(encoded) && recordedId(encoded) === id) return encoded;
  if (NOT_A_RAW_NAME.test(id)) return null;
  const legacy = join(dir, `${id}.json`);
  return existsSync(legacy) && recordedId(legacy) === id ? legacy : null;
}

/** Write `id`'s record under its encoded name, retiring its unencoded file if it had one. */
export function writeStateFile(dir: string, id: string, text: string): void {
  const path = stateFilePath(dir, id);
  const current = findStateFile(dir, id);
  mkdirSync(dir, { recursive: true });
  if (current !== path) moveOccupantHome(dir, path);
  writeFileSync(path, text, "utf8");
  // Only after the new file landed. Leaving the old one would list the record twice.
  if (current !== null && current !== path) rmSync(current);
}

/** If another id's unencoded file sits at `path`, move it to its own encoded name. */
function moveOccupantHome(dir: string, path: string): void {
  if (!existsSync(path)) return;
  const home = stateFilePath(dir, recordedId(path));
  if (existsSync(home)) {
    if (recordedId(home) === recordedId(path)) {
      throw new Error(`state files ${path} and ${home} both hold "${recordedId(path)}"`);
    }
    moveOccupantHome(dir, home);
  }
  renameSync(path, home);
}
