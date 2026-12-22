import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pkg from "../../package.json" with { type: "json" };
import { readApprovals } from "../../src/approvals.ts";
import { type Context, type Io, main, parseSessionArgs } from "../../src/cli.ts";
import { sandyPaths } from "../../src/paths.ts";
import { fakeKeychain } from "./fake-keychain.ts";

function capture(
  answers: string[] = [],
  secretInput: string | null = null,
): Io & { stdout: string; stderr: string; asked: string[] } {
  const io = {
    stdout: "",
    stderr: "",
    asked: [] as string[],
    async readSecret() {
      return secretInput;
    },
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

  test("--help prints the usage", async () => {
    const io = capture();
    expect(await main(["--help"], io)).toBe(0);
    expect(io.stdout).toContain("Usage:");
  });

  test("an unknown option fails with code 2", async () => {
    const io = capture();
    expect(await main(["--nope"], io)).toBe(2);
    expect(io.stderr).toContain("--nope");
    expect(io.stderr).toContain("Usage:");
  });

  test("a command without -- fails with code 2", async () => {
    const io = capture();
    expect(await main(["zsh"], io)).toBe(2);
    expect(io.stderr).toContain("sandy -- zsh");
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

  test("test and doctor with a wrong argument fail with code 2", async () => {
    const io = capture();
    expect(await main(["test", "--nope"], io)).toBe(2);
    expect(await main(["doctor", "--nope"], io)).toBe(2);
    expect(await main(["doctor", "--clean", "x"], io)).toBe(2);
    expect(io.stderr).toContain("sandy test: unexpected argument: --nope");
    expect(io.stderr).toContain("sandy doctor: unexpected argument: --nope");
    expect(io.stderr).toContain("sandy doctor: unexpected argument: x");
  });

  test("--help lists test and doctor", async () => {
    const io = capture();
    await main(["--help"], io);
    expect(io.stdout).toContain("sandy test ");
    expect(io.stdout).toContain("sandy doctor [--clean]");
  });
});

describe("parseSessionArgs", () => {
  test("has defaults", () => {
    expect(parseSessionArgs([])).toEqual({ allow: [], dryRun: false, command: [] });
  });

  test("reads the mode, the hosts, --dry-run and the command after --", () => {
    expect(
      parseSessionArgs([
        "--rw",
        "--allow",
        "a.com",
        "--allow=b.com",
        "--dry-run",
        "--",
        "zsh",
        "-l",
      ]),
    ).toEqual({ mode: "rw", allow: ["a.com", "b.com"], dryRun: true, command: ["zsh", "-l"] });
    expect(parseSessionArgs(["--ro"]).mode).toBe("ro");
  });

  test("options after -- belong to the command", () => {
    expect(parseSessionArgs(["--", "ls", "--rw"]).command).toEqual(["ls", "--rw"]);
  });

  test("rejects --ro together with --rw", () => {
    expect(() => parseSessionArgs(["--ro", "--rw"])).toThrow("either --ro or --rw");
  });

  test("reads and checks --model and --effort", () => {
    expect(parseSessionArgs(["--model", "opus", "--effort=max"])).toMatchObject({
      model: "opus",
      effort: "max",
    });
    expect(() => parseSessionArgs(["--model", "claude-agent/opus"])).toThrow(
      "--model claude-agent/opus: expected a claude-agent model",
    );
    expect(() => parseSessionArgs(["--model="])).toThrow("--model");
    expect(() => parseSessionArgs(["--effort", "ultra"])).toThrow("--effort ultra:");
  });
});

describe("sandy --dry-run", () => {
  let base: string;
  let ctx: Context;

  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "sandy-dry-")));
    await mkdir(join(base, "home"));
    await mkdir(join(base, "app", "src"), { recursive: true });
    // In a Git repository, the root is the top level (app), and the workdir is the start directory.
    expect(Bun.spawnSync(["git", "init", "-q", join(base, "app")]).exitCode).toBe(0);
    ctx = { cwd: join(base, "app", "src"), env: {}, home: join(base, "home"), tty: true };
  });
  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  test("writes the run files and prints them", async () => {
    const io = capture();
    expect(await main(["--dry-run", "--", "zsh"], io, ctx)).toBe(0);
    expect(io.stdout).toContain("# sandy dry run: nothing was started.");
    expect(io.stdout).toContain(`workdir: "${join(base, "app", "src")}"`);
    expect(io.stdout).toContain(
      "--net-default deny --net-rule allow@api.anthropic.com:tcp:443 --tls-intercept",
    );
    expect(io.stdout).toMatch(/msb exec -t sandy-app-[a-f0-9]{8} -- zsh/);
    // The secrets: flags and an export line that reads the value, but no value.
    expect(io.stdout).toContain(
      "#   CLAUDE_CODE_OAUTH_TOKEN from keychain:sandy/CLAUDE_CODE_OAUTH_TOKEN",
    );
    expect(io.stdout).toContain(
      "--secret CLAUDE_CODE_OAUTH_TOKEN:headers=authorization@api.anthropic.com",
    );
    expect(io.stdout).toContain("--secret-violation-action block-and-log");
    expect(io.stdout).toContain(
      'CLAUDE_CODE_OAUTH_TOKEN="$(security find-generic-password -s sandy -a CLAUDE_CODE_OAUTH_TOKEN -w)"',
    );

    const runs = join(base, "home", ".local", "state", "sandy", "runs");
    const [run] = await readdir(runs);
    expect(run).toMatch(/^sandy-app-[a-f0-9]{8}-\d{8}-\d{6}$/);
    expect((await readdir(join(runs, run ?? ""))).sort()).toEqual([
      "Sandboxfile.yaml",
      "commands.sh",
      "managed-config.jsonc",
    ]);
    // The plan directory of the project exists, readable only by the user.
    const plans = join(base, "home", ".opencode", "plan");
    const [planDir] = await readdir(plans);
    expect((await stat(join(plans, planDir ?? ""))).mode & 0o777).toBe(0o700);
  });

  test("shows the model of the global config and of the flags", async () => {
    const none = capture();
    expect(await main(["--dry-run"], none, ctx)).toBe(0);
    expect(none.stdout).toContain("# Model:    the default of OpenCode\n");

    await mkdir(join(base, "home", ".config", "sandy"), { recursive: true });
    await writeFile(
      join(base, "home", ".config", "sandy", "config.jsonc"),
      '{ "model": "opus", "effort": "high" }',
    );
    const global = capture();
    expect(await main(["--dry-run"], global, ctx)).toBe(0);
    expect(global.stdout).toContain("# Model:    claude-agent/opus#high\n");

    const flags = capture();
    expect(await main(["--dry-run", "--model", "sonnet", "--effort", "low"], flags, ctx)).toBe(0);
    expect(flags.stdout).toContain("# Model:    claude-agent/sonnet#low\n");
  });

  test("a wrong effort fails with code 2, an effort without a model with code 1", async () => {
    expect(await main(["--dry-run", "--effort", "ultra"], capture(), ctx)).toBe(2);
    const io = capture();
    expect(await main(["--dry-run", "--effort", "max"], io, ctx)).toBe(1);
    expect(io.stderr).toContain("effort max needs a model");
  });

  test("an unapproved project config stops the session", async () => {
    await writeFile(join(base, "app", ".sandy.jsonc"), '{ "network": { "allow": ["x.com"] } }');
    const io = capture();
    expect(await main(["--dry-run"], io, ctx)).toBe(1);
    expect(io.stderr).toContain("sandy approve");
  });
});

describe("sandy token set", () => {
  const TOKEN = `sk-ant-oat01-${"x7_Y-".repeat(20)}AA`;
  let base: string;
  let ctx: Context;
  let keychain: ReturnType<typeof fakeKeychain>;

  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "sandy-token-")));
    keychain = fakeKeychain("darwin");
    ctx = { cwd: base, env: {}, home: base, tty: false, secrets: keychain };
  });
  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  test("stores the Claude token from the input, without whitespace", async () => {
    const io = capture([], `${TOKEN.slice(0, 40)}\n${TOKEN.slice(40)}\n`);
    expect(await main(["token", "set", "claude"], io, ctx)).toBe(0);
    expect(keychain.items.get("sandy/CLAUDE_CODE_OAUTH_TOKEN")).toBe(TOKEN);
    expect(io.stdout).toContain(`Stored CLAUDE_CODE_OAUTH_TOKEN (${TOKEN.length} characters)`);
    expect(io.stdout + io.stderr).not.toContain(TOKEN);
  });

  test("rejects a cut-off token and stores nothing", async () => {
    const io = capture([], TOKEN.slice(0, 91));
    expect(await main(["token", "set", "claude"], io, ctx)).toBe(1);
    expect(io.stderr).toContain("91 characters");
    expect(keychain.items.size).toBe(0);
  });

  test("a stopped input stores nothing", async () => {
    const io = capture([], null);
    expect(await main(["token", "set", "claude"], io, ctx)).toBe(1);
    expect(keychain.items.size).toBe(0);
  });

  test("an unknown secret or a source that is not keychain: is an error", async () => {
    expect(await main(["token", "set", "NOPE"], capture([], "x"), ctx)).toBe(1);
    await mkdir(join(base, ".config", "sandy"), { recursive: true });
    await writeFile(
      join(base, ".config", "sandy", "config.jsonc"),
      '{ "secrets": { "GH": { "source": "env:GH", "hosts": ["api.github.com"], "headers": ["authorization"] } } }',
    );
    const io = capture([], "value");
    expect(await main(["token", "set", "GH"], io, ctx)).toBe(1);
    expect(io.stderr).toContain("only keychain: sources");
  });

  test("wrong arguments fail with code 2", async () => {
    expect(await main(["token"], capture(), ctx)).toBe(2);
    expect(await main(["token", "get", "claude"], capture(), ctx)).toBe(2);
  });
});

describe("sandy approve", () => {
  let base: string;
  let ctx: Context;

  beforeEach(async () => {
    base = await realpath(await mkdtemp(join(tmpdir(), "sandy-cli-")));
    await mkdir(join(base, "home"));
    await mkdir(join(base, "app"));
    ctx = { cwd: join(base, "app"), env: {}, home: join(base, "home"), tty: false };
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
