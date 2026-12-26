import {
  existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync,
} from "node:fs";
import { join, resolve, sep } from "node:path";

/**
 * One id → one flat file name. Proposal ids embed text from upstream feeds (a Renovate update id
 * like `@types/node`, a calendar deadline id), so an id used raw as a file name could:
 *   - contain `/` or `\`: the record lands in a subdirectory, or (with `..`) outside the state
 *     directory altogether;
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

/**
 * True when `name` is what `stateFileStem` produces for some id, so a file of that name may belong
 * to that id rather than be the old, unencoded file of `name` itself.
 */
export function isStateFileStem(name: string): boolean {
  const id = name.replace(/%([0-9A-F]{2})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
  return stateFileStem(id) === name;
}

/**
 * What an old, unencoded path could not contain. Windows also drops a trailing dot or space from a
 * directory name, so such a segment would not name the directory it spells. POSIX allows anything
 * but NUL (`/` separates segments on both).
 */
const hasUnusableChar = (id: string): boolean =>
  process.platform === "win32" ? /[\\:*?"<>|]|\p{Cc}|[. ]\//u.test(id) : id.includes("\0");

/**
 * The existing file named by the raw `id`, as written before `stateFileStem`, or `null`. An id
 * containing `/` was stored in subdirectories (`@types/node` → `@types/node.json`); those are
 * followed only strictly inside `dir`, and never through a symlink. The caller must still check
 * that the file is `id`'s: see `findStateFile` on names containing `%`.
 */
export function findUnencodedFile(dir: string, id: string, extension: string): string | null {
  if (hasUnusableChar(id)) return null;
  if (id.split("/").some((s) => s === "" || s === "." || s === "..")) return null;
  const path = join(dir, `${id}${extension}`);
  if (!resolve(path).startsWith(resolve(dir) + sep)) return null;
  if (!id.includes("/")) return existsSync(path) ? path : null;

  const names = `${id}${extension}`.split("/");
  let current = dir;
  for (const [i, name] of names.entries()) {
    current = join(current, name);
    const stat = lstatSync(current, { throwIfNoEntry: false }); // a symlink is neither kind below
    if (stat === undefined) return null;
    if (i < names.length - 1 ? !stat.isDirectory() : !stat.isFile()) return null;
  }
  return path;
}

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
  const legacy = findUnencodedFile(dir, id, ".json");
  return legacy !== null && recordedId(legacy) === id ? legacy : null;
}

/**
 * Every record file in `dir`, one per id: the flat files, plus old records still nested in
 * subdirectories. A nested file is listed only if `findStateFile` would return it, so one already
 * superseded by its encoded file is not listed twice.
 */
export function listStateFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const entries = readdirSync(dir, { withFileTypes: true });
  const flat = entries.filter((e) => !e.isDirectory() && e.name.endsWith(".json")).map((e) => join(dir, e.name));
  const nestedIds = new Set(
    entries.filter((e) => e.isDirectory()).flatMap((e) => jsonFilesUnder(join(dir, e.name))).map(recordedId),
  );
  const nested = [...nestedIds].flatMap((id) => {
    if (!id.includes("/")) return [];
    const path = findStateFile(dir, id);
    return path === null || path === stateFilePath(dir, id) ? [] : [path];
  });
  return [...flat, ...nested];
}

/** All `.json` files below `dir`, at any depth, not following symlinks. */
function jsonFilesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isDirectory()) return jsonFilesUnder(path);
    return e.isFile() && e.name.endsWith(".json") ? [path] : [];
  });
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
