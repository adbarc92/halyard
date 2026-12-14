/**
 * Tiny flag parser for the CLI, extracted so it's unit-testable (cli.ts self-executes
 * `main()` on import). Supports `--key value` pairs and bare `--flag` booleans ("true").
 * A value that itself begins with `--` is treated as the next flag, so the preceding flag
 * becomes a boolean.
 */
export function parseFlags(argv: string[]): Record<string, string> {
  const flags: Record<string, string> = {};
  for (const [key, value] of flagPairs(argv)) flags[key] = value; // a repeated flag: last wins
  return flags;
}

/** Every value given for a repeatable flag, in order (e.g. `--work-item a --work-item b`). */
export function flagValues(argv: string[], name: string): string[] {
  return flagPairs(argv)
    .filter(([key]) => key === name)
    .map(([, value]) => value);
}

function flagPairs(argv: string[]): Array<[string, string]> {
  return scan(argv).pairs;
}

/**
 * The tokens in `argv` that are neither a flag nor a flag's value, in order — e.g. the `tt:abc`
 * of an unquoted `--work-item owner/repo#12 tt:abc`, or the `stuck` of `status stuck`. No command
 * takes a positional argument after its subcommand, so the CLI rejects any of these.
 */
export function strayPositionals(argv: string[]): string[] {
  return scan(argv).positionals;
}

function scan(argv: string[]): { pairs: Array<[string, string]>; positionals: string[] } {
  const pairs: Array<[string, string]> = [];
  const positionals: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i];
    if (tok === undefined) continue;
    if (tok.startsWith("--")) {
      const key = tok.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        pairs.push([key, next]);
        i++;
      } else {
        pairs.push([key, "true"]);
      }
    } else {
      positionals.push(tok);
    }
  }
  return { pairs, positionals };
}

/** The stderr message for stray positional tokens: names each one, quoted, and the accepted flags. */
export function strayPositionalsMessage(command: string, stray: readonly string[], accepted: readonly string[]): string {
  const list = stray.map((t) => JSON.stringify(t)).join(", ");
  return (
    `halyard ${command}: unexpected argument${stray.length === 1 ? "" : "s"} ${list} ` +
    `(this command takes only flags; quote a flag value that contains spaces)\n` +
    `accepted: ${accepted.length > 0 ? [...accepted].sort().map((n) => `--${n}`).join(", ") : "(none)"}`
  );
}

/**
 * The flags in `flags` that are not in `accepted`, sorted. A command declares the flags it
 * accepts; anything else is a typo or a flag it doesn't support, and is rejected rather than
 * silently ignored.
 */
export function unknownFlags(flags: Record<string, string>, accepted: readonly string[]): string[] {
  return Object.keys(flags)
    .filter((k) => !accepted.includes(k))
    .sort();
}

/**
 * The stderr message for unknown flags: names each one and the accepted set, so the caller can
 * see what was dropped and what to type instead.
 */
export function unknownFlagsMessage(command: string, unknown: readonly string[], accepted: readonly string[]): string {
  const list = (names: readonly string[]): string => names.map((n) => `--${n}`).join(", ");
  return (
    `halyard ${command}: unknown flag${unknown.length === 1 ? "" : "s"} ${list(unknown)}\n` +
    `accepted: ${accepted.length > 0 ? list([...accepted].sort()) : "(none)"}`
  );
}

/**
 * True when `--name` appears in `argv` with no usable value — at the end of argv, before another
 * `--flag`, or as an empty string. Reads the raw tokens, so a value literally named `true` still
 * counts as a value (parseFlags alone cannot tell it apart from a bare boolean flag).
 */
export function flagMissingValue(argv: string[], name: string): boolean {
  return argv.some((tok, i) => {
    if (tok !== `--${name}`) return false;
    const next = argv[i + 1];
    return next === undefined || next === "" || next.startsWith("--");
  });
}

export function requireFlag(flags: Record<string, string>, name: string): string {
  const v = flags[name];
  if (!v) {
    throw new Error(`missing required --${name}`);
  }
  return v;
}
