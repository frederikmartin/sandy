import { describe, expect, test } from "bun:test";
import pkg from "../../package.json" with { type: "json" };
import { main } from "../../src/cli.ts";

describe("cli", () => {
  test("--version prints the package version", () => {
    expect(main(["--version"])).toEqual({ code: 0, out: `${pkg.version}\n` });
  });

  test("no argument prints the usage", () => {
    const { code, out } = main([]);
    expect(code).toBe(0);
    expect(out).toContain("Usage:");
  });

  test("an unknown argument fails with code 2", () => {
    const { code, out } = main(["--nope"]);
    expect(code).toBe(2);
    expect(out).toContain("unknown argument: --nope");
  });
});
