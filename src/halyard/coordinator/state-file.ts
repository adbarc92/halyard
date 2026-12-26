/**
 * One id → one flat file name. Proposal ids embed text from upstream feeds (a Renovate update id
 * like `@types/node`, a calendar deadline id), so an id used raw as a file name could:
 *   - contain `/` or `\`: the record lands in a subdirectory the queue listing never reads, or
 *     (with `..`) outside the state directory altogether;
 *   - contain `:` on Windows: the record is written to an alternate data stream, invisible to git;
 *   - contain `* ? " < > |`: the write fails on Windows only.
 *
 * Those characters are percent-encoded (and `%` itself, so two ids never share a name). Every
 * other id maps to itself, so state files already on disk keep their names.
 */
export function stateFileStem(id: string): string {
  return id.replace(
    /[%/\\:*?"<>|]|\p{Cc}/gu,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`,
  );
}
