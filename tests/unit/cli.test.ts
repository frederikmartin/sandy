import { describe, expect, test } from "bun:test";
import pkg from "../../package.json" with { type: "json" };
import { type Io, main } from "../../src/cli.ts";

function capture(): Io & { stdout: string; stderr: string } {
  const io = {
    stdout: "",
    stderr: "",
    out(text: string) {
      io.stdout += text;
    },
    err(text: string) {
      io.stderr += text;
    },
  };
  return io;
}

describe("cli", () => {
  test("--version prints the package version", async () => {
    const io = capture();
    expect(await main(["--version"], io)).toBe(0);
    expect(io.stdout).toBe(`${pkg.version}\n`);
  });

  test("no argument prints the usage", async () => {
    const io = capture();
    expect(await main([], io)).toBe(0);
    expect(io.stdout).toContain("Usage:");
  });

  test("an unknown argument fails with code 2", async () => {
    const io = capture();
    expect(await main(["--nope"], io)).toBe(2);
    expect(io.stderr).toContain("unknown argument: --nope");
  });

  test("build --dry-run prints the msb commands and runs nothing", async () => {
    const io = capture();
    expect(await main(["build", "--dry-run"], io)).toBe(0);
    expect(io.stdout).toContain("# snapshot: sandy-base-oc");
    expect(io.stdout).toContain("msb run --name sandy-build");
    expect(io.stdout).toContain("< base/prepare.sh");
    expect(io.stdout).toContain("< base/verify.sh");
  });

  test("build with an unknown option fails with code 2", async () => {
    const io = capture();
    expect(await main(["build", "--nope"], io)).toBe(2);
    expect(io.stderr).toContain("sandy build:");
  });
});
