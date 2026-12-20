import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pkg from "../../package.json" with { type: "json" };
import { readApprovals } from "../../src/approvals.ts";
import { type Context, type Io, main } from "../../src/cli.ts";
import { sandyPaths } from "../../src/paths.ts";

function capture(answers: string[] = []): Io & { stdout: string; stderr: string; asked: string[] } {
  const io = {
    stdout: "",
    stderr: "",
    asked: [] as string[],
    out(text: string) {
      io.stdout += text;
    },
    err(text: string) {
      io.stderr += text;
    },
    async ask(question: string) {
      io.asked.push(question);
      return answers.shift() ?? null;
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

describe("sandy approve", () => {
  let base: string;
  let ctx: Context;

  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "sandy-cli-")));
    await mkdir(join(base, "home"));
    await mkdir(join(base, "app"));
    ctx = { cwd: join(base, "app"), env: {}, home: join(base, "home") };
  });
  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  const writeProject = (json: string) => writeFile(join(ctx.cwd, ".sandy.jsonc"), json);
  const approvals = async () => (await readApprovals(sandyPaths({}, ctx.home).state)).projects;

  test("without .sandy.jsonc there is nothing to approve", async () => {
    const io = capture();
    expect(await main(["approve"], io, ctx)).toBe(0);
    expect(io.stdout).toContain("Nothing to approve");
    expect(io.asked).toEqual([]);
  });

  test("a stricter config needs no approval", async () => {
    await writeProject('{ "network": { "deny": ["a.com"] } }');
    const io = capture();
    expect(await main(["approve"], io, ctx)).toBe(0);
    expect(io.stdout).toContain("only makes the rules stricter");
  });

  test("shows the settings and the hash, and records a yes", async () => {
    await writeProject('{ "network": { "allow": ["*.foo.com"], "presets": ["npm"] } }');
    const io = capture(["y"]);
    expect(await main(["approve"], io, ctx)).toBe(0);
    expect(io.stdout).toContain("+ network.allow *.foo.com  (new)");
    expect(io.stdout).toContain("+ network.presets npm  (new)");
    expect(io.stdout).toMatch(/SHA-256: [a-f0-9]{64}/);
    expect(io.stdout).toContain("Approved.");
    expect(Object.values(await approvals())).toHaveLength(1);

    const again = capture();
    expect(await main(["approve"], again, ctx)).toBe(0);
    expect(again.stdout).toContain("already approved");
    expect(again.asked).toEqual([]);
  });

  test("shows new and removed settings after a change", async () => {
    await writeProject('{ "network": { "allow": ["a.com", "b.com"] } }');
    expect(await main(["approve"], capture(["yes"]), ctx)).toBe(0);
    await writeProject('{ "network": { "allow": ["b.com", "c.com"] } }');
    const io = capture(["n"]);
    expect(await main(["approve"], io, ctx)).toBe(1);
    expect(io.stdout).toContain("    network.allow b.com\n");
    expect(io.stdout).toContain("+ network.allow c.com  (new)");
    expect(io.stdout).toContain("- network.allow a.com  (removed since the last approval)");
    expect(io.stderr).toContain("Not approved.");
  });

  test("no answer means no approval", async () => {
    await writeProject('{ "network": { "allow": ["a.com"] } }');
    const io = capture([]);
    expect(await main(["approve"], io, ctx)).toBe(1);
    expect(await approvals()).toEqual({});
  });

  test("an invalid project config is an error", async () => {
    await writeProject('{ "env": { "A": "1" } }');
    const io = capture(["y"]);
    expect(await main(["approve"], io, ctx)).toBe(1);
    expect(io.stderr).toContain("invalid config");
    expect(io.asked).toEqual([]);
  });
});
