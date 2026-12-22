import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ConfigError, parseJsonc } from "../../src/config.ts";
import { loadSession } from "../../src/load.ts";
import { sandyPaths } from "../../src/paths.ts";
import {
  ensureEmptyFile,
  execArgs,
  planSession,
  renderCommands,
  renderSandboxfile,
  rootDiskArgs,
  runIdFor,
  type SessionPlan,
  startLine,
  writeRunFiles,
} from "../../src/session.ts";

let base: string;
let home: string;
let ws: string;

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "sandy-session-")));
  // Spaces in both paths, so that the quoting is tested.
  home = join(base, "home dir");
  ws = join(base, "my app");
  await mkdir(home, { recursive: true });
  await mkdir(join(ws, "src"), { recursive: true });
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

async function plan(flags = {}, cwd = ws, command?: string[]): Promise<SessionPlan> {
  const paths = sandyPaths({}, home);
  const loaded = await loadSession({ cwd, paths, home, flags });
  return planSession(loaded, {
    stateDir: paths.state,
    cwd,
    ...(command ? { command } : {}),
    now: new Date(2026, 11, 20, 14, 30, 5),
  });
}

describe("planSession", () => {
  test("uses the run ID, the plan directory and the default command", async () => {
    const p = await plan();
    expect(p.runId).toBe(`${p.project.sandboxName}-20261220-143005`);
    expect(p.runDir).toBe(join(home, ".local/state/sandy/runs", p.runId));
    expect(p.planDir).toBe(join(home, ".opencode/plan", p.project.id));
    expect(p.lockPath).toBe(join(home, ".local/state/sandy/locks", `${p.project.id}.lock`));
    expect(p.command).toEqual(["opencode", "--standalone"]);
    expect(p.snapshot.group).toMatch(/^sandy-base-oc/);
    expect(p.snapshot.checkpoint).toBe("base");
  });

  test("ro mode mounts the workspace read-only at the same path", async () => {
    const [workspace, planMount, managed] = (await plan()).mounts;
    expect(workspace).toEqual({ type: "bind", source: ws, target: ws, readonly: true });
    expect(planMount).toMatchObject({
      target: "/home/node/.opencode/plan",
      noexec: true,
      nosuid: true,
      nodev: true,
    });
    expect(planMount).not.toHaveProperty("readonly");
    expect(managed).toMatchObject({ target: "/etc/opencode/opencode.jsonc", readonly: true });
  });

  test("rw mode mounts the workspace writable with mirrored permissions", async () => {
    const [workspace] = (await plan({ mode: "rw" })).mounts;
    expect(workspace).toEqual({ type: "bind", source: ws, target: ws, hostPermissions: "mirror" });
  });

  test("the workdir is the start directory", async () => {
    expect((await plan({}, join(ws, "src"))).workdir).toBe(join(ws, "src"));
  });

  test("the create command has the snapshot, the file and a deny-by-default network", async () => {
    const p = await plan({ allow: ["extra.example.com"] });
    expect(p.createArgs).toEqual([
      "create",
      "--name",
      p.project.sandboxName,
      "--replace",
      "--from-snapshot",
      p.snapshot.group,
      "--checkpoint",
      "base",
      "--file",
      p.sandboxfilePath,
      "--net-default",
      "deny",
      "--net-rule",
      "allow@api.anthropic.com:tcp:443,allow@extra.example.com:tcp:443",
      "--tls-intercept",
    ]);
    expect(p.network.rules.some((r) => r.includes("dns"))).toBe(false);
    expect(p.rmArgs).toEqual(["rm", "-f", p.project.sandboxName]);
  });

  test("two runs in the same second get different run directories", async () => {
    const first = await plan();
    await writeRunFiles(first, false);
    const second = await plan();
    expect(second.runId).toBe(`${first.runId}-2`);
    await writeRunFiles(second, false);
  });

  test("takes the command after --", async () => {
    expect((await plan({}, ws, ["zsh", "-l"])).command).toEqual(["zsh", "-l"]);
  });
});

describe("renderSandboxfile", () => {
  test("has the resources, the user, the profile, the env and the mounts", async () => {
    const yaml = renderSandboxfile(await plan());
    expect(yaml).toContain('memory: "8G"');
    expect(yaml).toContain('max_duration: "12h"');
    expect(yaml).toContain('user: "node"');
    expect(yaml).toContain('security: "restricted"');
    expect(yaml).toContain(`workdir: "${ws}"`);
    expect(yaml).toContain('  NODE_EXTRA_CA_CERTS: "/.msb/tls/ca.pem"');
    expect(yaml).toContain('  CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1"');
    expect(yaml).toContain(`  - bind: "${ws}"\n    target: "${ws}"\n    readonly: true\n`);
    expect(yaml).toContain(
      '    target: "/etc/opencode/opencode.jsonc"\n    readonly: true\n    nodev: true\n',
    );
  });

  test("quotes paths with special characters", async () => {
    const p = await plan();
    p.workdir = '/a "b"\\c';
    expect(renderSandboxfile(p)).toContain('workdir: "/a \\"b\\"\\\\c"');
  });

  test("rw mode sets host_permissions", async () => {
    expect(renderSandboxfile(await plan({ mode: "rw" }))).toContain('host_permissions: "mirror"');
  });

  test("the parsed YAML has the same values", async () => {
    const p = await plan({ mode: "rw" });
    const data = Bun.YAML.parse(renderSandboxfile(p)) as Record<string, unknown>;
    expect(data.workdir).toBe(ws);
    expect(data.cpus).toBe(4);
    expect((data.mounts as unknown[])[0]).toEqual({
      bind: ws,
      target: ws,
      host_permissions: "mirror",
    });
  });
});

describe("commands", () => {
  test("exec uses -t only with a terminal", async () => {
    const p = await plan();
    expect(execArgs(p, true)).toEqual([
      "exec",
      "-t",
      p.project.sandboxName,
      "--",
      "opencode",
      "--standalone",
    ]);
    expect(execArgs(p, false)).toEqual([
      "exec",
      p.project.sandboxName,
      "--",
      "opencode",
      "--standalone",
    ]);
  });

  test("commands.sh has create, exec and rm, with quoted paths", async () => {
    const p = await plan();
    const script = renderCommands(p, true);
    expect(script.split("\n").filter((l) => l.startsWith("msb "))).toHaveLength(3);
    expect(script).toContain(` --file '${p.sandboxfilePath}' `);
  });
});

describe("masks", () => {
  test("a file mask is the empty file, a directory mask is a read-only tmpfs", async () => {
    const paths = sandyPaths({}, home);
    const loaded = await loadSession({ cwd: ws, paths, home });
    const p = await planSession(loaded, {
      stateDir: paths.state,
      cwd: ws,
      emptyFile: "/e/empty",
      masks: [
        { path: join(ws, "apps/.env"), rel: "apps/.env", kind: "file", reason: "pattern" },
        { path: join(ws, ".ssh"), rel: ".ssh", kind: "dir", reason: "pattern" },
      ],
    });
    expect(p.mounts.slice(1, 3)).toEqual([
      {
        type: "bind",
        source: "/e/empty",
        target: join(ws, "apps/.env"),
        readonly: true,
        nodev: true,
      },
      { type: "tmpfs", target: join(ws, ".ssh"), size: "1M", readonly: true },
    ]);
    expect(p.watchPaths).toEqual([join(ws, ".ssh"), join(ws, "apps"), join(ws, "apps/.env")]);
    expect(startLine(p)).toContain("2 masks");
    const yaml = renderSandboxfile(p);
    expect(yaml).toContain(
      `  - tmpfs: { size: "1M" }\n    target: "${join(ws, ".ssh")}"\n    readonly: true\n`,
    );
  });

  test("masks need the empty file", async () => {
    const paths = sandyPaths({}, home);
    const loaded = await loadSession({ cwd: ws, paths, home });
    const mask = { path: join(ws, ".env"), rel: ".env", kind: "file" as const, reason: "pattern" };
    await expect(
      planSession(loaded, { stateDir: paths.state, cwd: ws, masks: [mask] }),
    ).rejects.toThrow("empty file");
  });

  test("ensureEmptyFile creates the file and repairs a changed one", async () => {
    const share = join(base, "share");
    const path = await ensureEmptyFile(share);
    expect((await stat(path)).size).toBe(0);
    expect((await stat(path)).mode & 0o777).toBe(0o444);
    await chmod(path, 0o644);
    await writeFile(path, "SECRET");
    await ensureEmptyFile(share);
    expect(await readFile(path, "utf8")).toBe("");
    expect((await stat(path)).mode & 0o777).toBe(0o444);
  });
});

describe("rw mode", () => {
  const rwPlan = async () => {
    const paths = sandyPaths({}, home);
    const loaded = await loadSession({ cwd: ws, paths, home, flags: { mode: "rw" } });
    return planSession(loaded, {
      stateDir: paths.state,
      cwd: ws,
      protectedPaths: [
        { path: join(ws, ".git"), rel: ".git", kind: "dir" },
        { path: join(ws, ".sandy.jsonc"), rel: ".sandy.jsonc", kind: "file" },
      ],
      dependencyDirs: [
        { path: join(ws, "node_modules"), rel: "node_modules", exists: true },
        { path: join(ws, "packages/a/.venv"), rel: "packages/a/.venv", exists: false },
      ],
    });
  };

  test("protected paths are read-only mounts, dependency folders are named volumes", async () => {
    const p = await rwPlan();
    expect(p.mounts.slice(1, 5)).toEqual([
      {
        type: "bind",
        source: join(ws, ".git"),
        target: join(ws, ".git"),
        readonly: true,
        nodev: true,
      },
      {
        type: "bind",
        source: join(ws, ".sandy.jsonc"),
        target: join(ws, ".sandy.jsonc"),
        readonly: true,
        nodev: true,
      },
      { type: "named", name: `sandy-${p.project.id}-1`, target: join(ws, "node_modules") },
      { type: "named", name: `sandy-${p.project.id}-2`, target: join(ws, "packages/a/.venv") },
    ]);
    expect(p.volumes.map((v) => v.createMountPoint)).toEqual([false, true]);
    expect(p.watchPaths).toContain(join(ws, ".git"));
    expect(p.watchPaths).toContain(join(ws, ".sandy.jsonc"));
    expect(renderSandboxfile(p)).toContain(
      `  - named: "sandy-${p.project.id}-1"\n    target: "${join(ws, "node_modules")}"\n`,
    );
  });

  test("ro mode ignores protected paths and dependency folders", async () => {
    const paths = sandyPaths({}, home);
    const loaded = await loadSession({ cwd: ws, paths, home });
    const p = await planSession(loaded, {
      stateDir: paths.state,
      cwd: ws,
      protectedPaths: [{ path: join(ws, ".git"), rel: ".git", kind: "dir" }],
      dependencyDirs: [{ path: join(ws, "node_modules"), rel: "node_modules", exists: true }],
    });
    expect(p.protectedPaths).toEqual([]);
    expect(p.volumes).toEqual([]);
    expect(p.mounts.some((m) => m.type === "named")).toBe(false);
  });
});

describe("instruction files", () => {
  const withInstructions = async (entries: string[]) => {
    const paths = sandyPaths({}, home);
    await mkdir(paths.config, { recursive: true });
    await writeFile(join(paths.config, "config.jsonc"), JSON.stringify({ instructions: entries }));
    return plan();
  };

  test("mounts each existing file read-only at its place in the VM, and warns about a missing one", async () => {
    await mkdir(join(home, ".claude"), { recursive: true });
    await writeFile(join(home, ".claude/CLAUDE.md"), "# rules\n");
    const p = await withInstructions(["~/.claude/CLAUDE.md", "~/.config/opencode/AGENTS.md"]);
    expect(p.instructions.map((f) => f.target)).toEqual(["/home/node/.claude/CLAUDE.md"]);
    expect(p.mounts).toContainEqual({
      type: "bind",
      source: join(home, ".claude/CLAUDE.md"),
      target: "/home/node/.claude/CLAUDE.md",
      readonly: true,
      nodev: true,
    });
    expect(p.warnings).toEqual([
      "the instruction file ~/.config/opencode/AGENTS.md does not exist. The session starts without it.",
    ]);
    expect(startLine(p)).toContain("0 masks, 1 instruction file, network:");
  });

  test("a symbolic link is resolved, a directory is an error", async () => {
    await mkdir(join(base, "dotfiles"), { recursive: true });
    await writeFile(join(base, "dotfiles/CLAUDE.md"), "# rules\n");
    await mkdir(join(home, ".claude"), { recursive: true });
    await symlink(join(base, "dotfiles/CLAUDE.md"), join(home, ".claude/CLAUDE.md"));
    const p = await withInstructions(["~/.claude/CLAUDE.md"]);
    expect(p.instructions[0]?.source).toBe(join(base, "dotfiles/CLAUDE.md"));

    await mkdir(join(home, "dir.md"));
    await expect(withInstructions(["~/dir.md"])).rejects.toThrow("is not a file");
  });

  test("no instruction files: no mounts, no warnings", async () => {
    const p = await plan();
    expect(p.instructions).toEqual([]);
    expect(p.warnings).toEqual([]);
    expect(startLine(p)).not.toContain("instruction");
  });
});

describe("managed config", () => {
  const embedded = () =>
    readFile(join(import.meta.dir, "..", "..", "base", "managed-config.jsonc"), "utf8");

  test("without a model, it is the embedded file", async () => {
    const p = await plan();
    await writeRunFiles(p, false);
    expect(await readFile(p.managedConfigPath, "utf8")).toBe(await embedded());
    expect(startLine(p)).not.toContain("model");
  });

  test("with a model, it adds the model and keeps all other settings", async () => {
    const p = await plan({ model: "opus", effort: "high" });
    await writeRunFiles(p, false);
    const { model, agents, ...rest } = parseJsonc(
      "managed",
      await readFile(p.managedConfigPath, "utf8"),
    ) as Record<string, unknown>;
    // The root model of OpenCode drops the effort, so only the agents have it.
    expect(model).toBe("claude-agent/opus");
    expect(agents).toEqual({
      build: { model: "claude-agent/opus#high" },
      plan: { model: "claude-agent/opus#high" },
    });
    expect(rest).toEqual(parseJsonc("embedded", await embedded()) as Record<string, unknown>);
    expect((await stat(p.managedConfigPath)).mode & 0o777).toBe(0o444);
    expect(startLine(p)).toContain("model claude-agent/opus#high, 0 masks");
  });
});

describe("rootDiskArgs", () => {
  test("no flag for the build size, the size for a larger disk, an error for a smaller one", () => {
    expect(rootDiskArgs("16G")).toEqual([]);
    expect(rootDiskArgs("32G")).toEqual(["--root-disk", "32G"]);
    expect(() => rootDiskArgs("8G")).toThrow(ConfigError);
  });
});

describe("runIdFor", () => {
  test("uses local date and time", () => {
    expect(runIdFor("sandy-x-1", new Date(2026, 0, 2, 3, 4, 5))).toBe("sandy-x-1-20260102-030405");
  });
});
