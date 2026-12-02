import { describe, expect, it } from "vitest";
import { flagValues, parseFlags, requireFlag, unknownFlags, unknownFlagsMessage } from "../src/halyard/cli-args.js";

describe("§E: CLI flag parsing", () => {
  it("parses --key value pairs", () => {
    expect(parseFlags(["--app", "aurora", "--surface", "web"])).toEqual({ app: "aurora", surface: "web" });
  });

  it("treats a bare trailing flag as a boolean", () => {
    expect(parseFlags(["--dry-run"])).toEqual({ "dry-run": "true" });
  });

  it("treats a flag whose 'value' is itself a flag as a boolean", () => {
    expect(parseFlags(["--verbose", "--app", "aurora"])).toEqual({ verbose: "true", app: "aurora" });
  });

  it("ignores non-flag leading tokens (e.g. subcommands handled by the dispatcher)", () => {
    expect(parseFlags(["run", "--app", "aurora"])).toEqual({ app: "aurora" });
  });

  it("flagValues collects every value of a repeatable flag, in order; parseFlags keeps the last", () => {
    const argv = ["--work-item", "o/r#1", "--app", "a", "--work-item", "o/r#2 alias"];
    expect(flagValues(argv, "work-item")).toEqual(["o/r#1", "o/r#2 alias"]);
    expect(flagValues(argv, "missing")).toEqual([]);
    expect(parseFlags(argv)["work-item"]).toBe("o/r#2 alias");
  });

  it("unknownFlags lists the keys outside the accepted set, sorted", () => {
    expect(unknownFlags({ app: "a", zeta: "1", bogus: "x" }, ["app"])).toEqual(["bogus", "zeta"]);
    expect(unknownFlags({ app: "a" }, ["app", "surface"])).toEqual([]);
  });

  it("unknownFlagsMessage names the unknown flags and the accepted set", () => {
    const msg = unknownFlagsMessage("status", ["bogus"], ["stuck", "release"]);
    expect(msg).toContain("halyard status: unknown flag --bogus");
    expect(msg).toContain("accepted: --release, --stuck");
    expect(unknownFlagsMessage("license", ["x", "y"], [])).toMatch(/unknown flags --x, --y\naccepted: \(none\)/);
  });

  it("requireFlag returns a present value and throws on a missing one", () => {
    expect(requireFlag({ app: "aurora" }, "app")).toBe("aurora");
    expect(() => requireFlag({}, "app")).toThrow(/--app/);
  });
});
