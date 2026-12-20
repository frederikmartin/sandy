// Helpers for the integration tests. They need `msb` and the base snapshot (`sandy build`).
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

export const REPO = join(import.meta.dir, "..", "..");
// The compiled binary. `bun src/cli.ts -- x` does not work: Bun removes a `--` directly after
// the script path.
export const CLI = join(REPO, "dist", "sandy");

/** The real msb binary. The mise shim does not work with a changed XDG_STATE_HOME. */
export function msbPath(): string {
  if (process.env.SANDY_MSB) return process.env.SANDY_MSB;
  const which = Bun.spawnSync(["mise", "which", "msb"]);
  if (which.exitCode !== 0) throw new Error("set SANDY_MSB to the msb binary");
  return which.stdout.toString().trim();
}

export const MSB = msbPath();

export const msbList = (): string => Bun.spawnSync([MSB, "ls"]).stdout.toString();

/** A test home: config, state and data directories in a temporary directory. */
export interface TestHome {
  base: string;
  env: Record<string, string | undefined>;
  cleanup(): Promise<void>;
}

export async function testHome(
  prefix: string,
  config: Record<string, unknown> = {},
): Promise<TestHome> {
  const base = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  await mkdir(join(base, "config", "sandy"), { recursive: true });
  await writeFile(
    join(base, "config", "sandy", "config.jsonc"),
    JSON.stringify({ plans: { hostDir: join(base, "plans") }, ...config }),
  );
  return {
    base,
    env: {
      ...process.env,
      SANDY_MSB: MSB,
      XDG_CONFIG_HOME: join(base, "config"),
      XDG_STATE_HOME: join(base, "state"),
      XDG_DATA_HOME: join(base, "data"),
    },
    cleanup: () => rm(base, { recursive: true, force: true }),
  };
}

/** A Git workspace with files. */
export async function workspace(
  home: TestHome,
  name: string,
  files: Record<string, string>,
): Promise<string> {
  const ws = join(home.base, name);
  await mkdir(ws, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    await mkdir(dirname(join(ws, rel)), { recursive: true });
    await writeFile(join(ws, rel), content);
  }
  if (Bun.spawnSync(["git", "init", "-q", ws]).exitCode !== 0) throw new Error("git init failed");
  return ws;
}

/** Start dist/sandy in a workspace. */
export function sandy(home: TestHome, ws: string, args: string[], stdin?: string) {
  return Bun.spawn([CLI, ...args], {
    cwd: ws,
    env: home.env,
    stdin: stdin === undefined ? "ignore" : new Blob([stdin]),
    stdout: "pipe",
    stderr: "pipe",
  });
}

/** Run dist/sandy to the end. */
export async function runSandy(home: TestHome, ws: string, args: string[], stdin?: string) {
  const proc = sandy(home, ws, args, stdin);
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, code };
}
