// scripts/install.sh in a temporary Git repository, with its own HOME, bin and data directories.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmod,
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readlink,
  realpath,
  rm,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const SCRIPT = join(import.meta.dir, "..", "..", "scripts", "install.sh");

let base: string;
let repo: string;
let bin: string;
let versions: string;
let link: string;
let fake: string;

const env = (extra: Record<string, string> = {}) => ({
  HOME: join(base, "home"),
  PATH: `${bin}:${process.env.PATH ?? ""}`,
  SANDY_BIN_DIR: bin,
  XDG_DATA_HOME: join(base, "data"),
  GIT_CONFIG_NOSYSTEM: "1",
  ...extra,
});

function run(args: string[], extra: Record<string, string> = {}) {
  const p = Bun.spawnSync(["sh", SCRIPT, ...args], { cwd: repo, env: env(extra) });
  return { code: p.exitCode, out: p.stdout.toString(), err: p.stderr.toString() };
}

function git(...args: string[]) {
  const p = Bun.spawnSync(
    ["git", "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args],
    {
      cwd: repo,
      env: env(),
    },
  );
  expect(p.exitCode).toBe(0);
  return p.stdout.toString().trim();
}

async function write(rel: string, content: string) {
  await mkdir(dirname(join(repo, rel)), { recursive: true });
  await writeFile(join(repo, rel), content);
}

const head = () => git("rev-parse", "--short=12", "HEAD");

beforeEach(async () => {
  base = await realpath(await mkdtemp(join(tmpdir(), "sandy-install-")));
  repo = join(base, "repo");
  bin = join(base, "bin");
  versions = join(base, "data", "sandy", "versions");
  link = join(bin, "sandy");
  fake = join(base, "fake-sandy");
  await mkdir(join(base, "home"), { recursive: true });
  await writeFile(fake, "#!/bin/sh\necho 0.0.0\n");
  await chmod(fake, 0o755);
  await mkdir(repo);
  git("init", "-q");
  await write("src/cli.ts", "export {};\n");
  await write("package.json", "{}\n");
  git("add", "-A");
  git("commit", "-q", "-m", "first");
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

describe("install", () => {
  test("copies the binary as the version of HEAD and links it", async () => {
    const r = run(["install", fake]);
    expect(r.code).toBe(0);
    const target = join(versions, head(), "sandy");
    expect(await readlink(link)).toBe(target);
    expect((await stat(target)).mode & 0o777).toBe(0o555);
    expect(Bun.spawnSync([link, "--version"]).stdout.toString()).toBe("0.0.0\n");
    expect(r.out).toContain(`installed version ${head()}`);
    expect(r.out).not.toContain("not on your PATH");
  });

  test("a second install of the same commit changes nothing", () => {
    run(["install", fake]);
    const r = run(["install", fake]);
    expect(r.code).toBe(0);
    expect(r.out).toContain(`version ${head()} is already installed`);
  });

  test("uncommitted build inputs stop the install, other files do not", async () => {
    await write("notes.md", "notes\n");
    expect(run(["check"]).code).toBe(0);

    await write("src/new.ts", "export {};\n");
    const r = run(["install", fake]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("?? src/new.ts");
    expect(r.err).toContain("SANDY_ALLOW_DIRTY=1");
    expect(await lstat(link).catch(() => undefined)).toBeUndefined();
  });

  test("SANDY_ALLOW_DIRTY=1 installs a dirty version under its own name", async () => {
    await write("src/cli.ts", "export const x = 1;\n");
    const r = run(["install", fake], { SANDY_ALLOW_DIRTY: "1" });
    expect(r.code).toBe(0);
    expect(await readlink(link)).toMatch(new RegExp(`/${head()}-dirty-\\d{8}-\\d{6}/sandy$`));
  });

  test("a file or a foreign link at the link path is not replaced", async () => {
    await mkdir(bin, { recursive: true });
    await writeFile(link, "my own sandy\n");
    const r = run(["install", fake]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("this script did not make it");
    expect(await Bun.file(link).text()).toBe("my own sandy\n");

    await rm(link);
    await symlink("/usr/bin/true", link);
    expect(run(["install", fake]).code).toBe(1);
    expect(run(["uninstall"]).code).toBe(1);
    expect(await readlink(link)).toBe("/usr/bin/true");
  });

  test("a binary that does not run is not installed", async () => {
    await writeFile(fake, "#!/bin/sh\nexit 1\n");
    const r = run(["install", fake]);
    expect(r.code).toBe(1);
    expect(r.err).toContain("does not run");
    expect(await readdir(versions)).toEqual([]);
  });

  test("keeps the newest versions and removes the older ones", async () => {
    const old: [string, string][] = [
      ["aaaaaaaaaaaa", "202001010000"],
      ["bbbbbbbbbbbb", "202101010000"],
      ["cccccccccccc", "202201010000"],
      ["dddddddddddd", "202301010000"],
    ];
    for (const [name, time] of old) {
      await mkdir(join(versions, name), { recursive: true });
      Bun.spawnSync(["touch", "-t", time, join(versions, name)]);
    }
    const r = run(["install", fake]);
    expect(r.code).toBe(0);
    expect((await readdir(versions)).sort()).toEqual(
      [head(), "cccccccccccc", "dddddddddddd"].sort(),
    );
    expect(r.out).toContain("removed the old version aaaaaaaaaaaa");
  });

  test("warns if the bin directory is not on the PATH", () => {
    const r = run(["install", fake], { PATH: process.env.PATH ?? "" });
    expect(r.out).toContain("is not on your PATH");
  });
});

describe("list, use and uninstall", () => {
  test("list marks the active version, use switches to another one", async () => {
    run(["install", fake]);
    const first = head();
    // Two installs in the same moment can have the same time. Make the order explicit.
    Bun.spawnSync(["touch", "-t", "202001010000", join(versions, first)]);
    await write("src/cli.ts", "export const y = 2;\n");
    git("commit", "-q", "-am", "second");
    run(["install", fake]);
    const second = head();

    expect(run(["list"]).out).toContain(`* ${second}\n  ${first}\n`);
    expect(run(["use", first]).code).toBe(0);
    expect(await readlink(link)).toBe(join(versions, first, "sandy"));
    expect(run(["list"]).out).toContain(`* ${first}`);

    expect(run(["use", "0123456789ab"]).err).toContain("is not installed");
    expect(run(["use", "../x"]).err).toContain("is not a version name");
  });

  test("uninstall removes the link and the versions", async () => {
    run(["install", fake]);
    const r = run(["uninstall"]);
    expect(r.code).toBe(0);
    expect(await lstat(link).catch(() => undefined)).toBeUndefined();
    expect(await lstat(versions).catch(() => undefined)).toBeUndefined();
    expect(run(["list"]).out).toContain("no installed versions");
  });
});
