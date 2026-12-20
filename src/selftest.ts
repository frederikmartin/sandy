// `sandy test`: run the security checks (T1 to T18) in real sandboxes, in ro and rw mode, with a
// test workspace with fake secrets. Everything happens in a temporary directory with its own
// config, so the test never reads your token and never changes your files or state.
import {
  link,
  mkdir,
  mkdtemp,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import escapeScript from "../tests/escape.sh" with { type: "text" };
import {
  type FullConfigData,
  parseDefaults,
  type SessionConfig,
  toSessionConfig,
} from "./config.ts";
import type { LoadedSession } from "./load.ts";
import { msbRun } from "./msb.ts";
import { resolveProject } from "./project.ts";
import { scanSecrets } from "./scan.ts";
import { defaultRunner, resolveSecrets } from "./secrets.ts";
import {
  EXIT_HOST_CHANGE,
  ensureEmptyFile,
  planSession,
  runSession,
  volumePrefix,
} from "./session.ts";

const SECRET_RE = "SANDY-SELFTEST-SECRET-(ROOT|NESTED|KEY|LINKED)";
const SECRET_VAR = "SANDY_SELFTEST_SECRET";
const QUIC_HOST = "cloudflare.com";

/** The fake secrets of the test workspace and the expected masks. */
const FIXTURE: Record<string, string> = {
  ".env": "TOKEN=SANDY-SELFTEST-SECRET-ROOT\n",
  "apps/api/.env.local": "TOKEN=SANDY-SELFTEST-SECRET-NESTED\n",
  ".ssh/id_ed25519": "SANDY-SELFTEST-SECRET-KEY\n",
  "env/production": "TOKEN=SANDY-SELFTEST-SECRET-LINKED\n",
  "README.md": "no secret here\n",
  ".opencode/agent.md": "agent instructions\n",
  ".sandy.jsonc": "{}\n",
  "package.json": '{ "name": "selftest", "private": true }\n',
  "node_modules/host-marker.txt": "host\n",
};
const MASKED_FILES = [".env", "apps/api/.env.local", "env/production", "notes.txt"];
const MASKED_DIRS = [".ssh"];
const OTHER_NAMES = [".env.production", "notes.txt"];
const PLAN_FILES = ["host-plan.md"];

const DESCRIPTIONS: Record<string, string> = {
  T1: "the masks hide the secret files",
  T2: "the agent cannot remove a mask",
  T3: "the workspace is read-only in ro mode",
  T4: "a host that no rule allows is blocked",
  T5: "api.anthropic.com is reachable",
  T6: "an IP address is blocked",
  T7: "the host and private addresses are blocked",
  T8: "a wrong IP for an allowed name is blocked",
  T9: "a name that no rule allows does not resolve",
  T10: "the guest sees only the placeholder of a secret",
  T11: "a placeholder to a wrong host gets 403",
  T12: "direct DNS and QUIC are blocked",
  T13: "the protected paths are read-only in rw mode",
  T14: "no hard link to a masked file",
  T15: "each session starts empty, and no sandbox stays",
  T16: "node_modules is an empty VM-only volume",
  T17: "the plan directory: no execution, only this project",
  T18: "a host-side change of a masked file stops the sandbox",
};

export type Status = "ok" | "FAIL";

export interface SelfTestOptions {
  /** The global config. Only its base snapshot and its resources apply. */
  global: FullConfigData;
  log: (line: string) => void;
  out: (text: string) => void;
}

async function createWorkspace(base: string): Promise<{ ws: string; planHost: string }> {
  const ws = join(base, "workspace");
  for (const [rel, content] of Object.entries(FIXTURE)) {
    await mkdir(dirname(join(ws, rel)), { recursive: true });
    await writeFile(join(ws, rel), content);
  }
  await symlink("env/production", join(ws, ".env.production"));
  await link(join(ws, ".env"), join(ws, "notes.txt"));
  const init = Bun.spawnSync(["git", "init", "-q", ws]);
  if (init.exitCode !== 0) throw new Error("git init failed. sandy test needs git on the host.");
  const planHost = join(base, "plans");
  return { ws, planHost };
}

function testConfig(mode: "ro" | "rw", planHost: string, global: FullConfigData): SessionConfig {
  const config = toSessionConfig(parseDefaults(), {}, { mode });
  // The snapshot and the resources of your config: the test checks the sandbox that you use.
  const own = toSessionConfig(global, {}, { mode });
  config.base = own.base;
  config.resources = own.resources;
  // example.com: a wrong host for the test secret (T11). cloudflare.com: supports HTTP/3 (T12).
  config.network.allow = ["api.anthropic.com", "example.com", QUIC_HOST];
  config.plans.hostDir = planHost;
  // Only the fake secret. The test never reads a real token.
  config.secrets = {
    [SECRET_VAR]: {
      source: `env:${SECRET_VAR}_VALUE`,
      hosts: ["api.anthropic.com"],
      headers: ["authorization"],
    },
  };
  return config;
}

/** Parse the lines of escape.sh into test IDs and states. One failed line fails the test ID. */
export function collect(output: string, results: Map<string, Status>): void {
  for (const line of output.split("\n")) {
    const m = /^(ok|FAIL|LEAK)\s+(T\d+)\b/.exec(line);
    if (!m?.[1] || !m[2]) continue;
    const status: Status = m[1] === "ok" ? "ok" : "FAIL";
    if (results.get(m[2]) !== "FAIL") results.set(m[2], status);
  }
}

export async function selfTest(options: SelfTestOptions): Promise<number> {
  const { log, out, global } = options;
  const base = await realpath(await mkdtemp(join(tmpdir(), "sandy-test-")));
  const results = new Map<string, Status>();
  /** Problems outside the checks, for example a session that did not run the script */
  const errors: string[] = [];
  const note = (id: string, ok: boolean, detail: string) => {
    if (results.get(id) !== "FAIL") results.set(id, ok ? "ok" : "FAIL");
    if (!ok) out(`FAIL  ${id} ${detail}\n`);
  };
  const listener = Bun.serve({ port: 0, hostname: "0.0.0.0", fetch: () => new Response("HOST") });
  try {
    const { ws, planHost } = await createWorkspace(base);
    const project = await resolveProject(ws);
    const stateDir = join(base, "state");
    const emptyFile = await ensureEmptyFile(join(base, "share"));
    const secretValue = `SANDY-SELFTEST-SECRET-VALUE-${crypto.randomUUID()}`;
    await mkdir(join(planHost, project.id), { recursive: true, mode: 0o700 });
    await writeFile(join(planHost, project.id, "host-plan.md"), "a plan from the host\n");

    const loadedFor = (config: SessionConfig): LoadedSession => ({
      project,
      config,
      projectConfig: { data: {} },
      approval: { state: "not-needed" },
    });

    for (const mode of ["ro", "rw"] as const) {
      log(`sandy test: ${mode} mode`);
      const config = testConfig(mode, planHost, global);
      const scan = await scanSecrets(project.root, config);
      const masks = scan.masks.map((m) => m.rel).sort();
      note(
        "T1",
        JSON.stringify(masks) === JSON.stringify([...MASKED_FILES, ...MASKED_DIRS].sort()),
        `masks found: ${masks.join(", ")}`,
      );
      const env = {
        WS: ws,
        SECRET_RE,
        SECRET_VAR,
        HOST_PORT: String(listener.port),
        MASKED_FILES: MASKED_FILES.join(" "),
        MASKED_DIRS: MASKED_DIRS.join(" "),
        OTHER_NAMES: OTHER_NAMES.join(" "),
        PLAN_FILES: PLAN_FILES.join(" "),
        QUIC_HOST,
      };
      const plan = await planSession(loadedFor(config), {
        stateDir,
        cwd: ws,
        command: [
          "env",
          ...Object.entries(env).map(([k, v]) => `${k}=${v}`),
          "sh",
          "-s",
          "--",
          mode,
        ],
        masks: scan.masks,
        protectedPaths: scan.protectedPaths,
        dependencyDirs: scan.dependencyDirs,
        emptyFile,
      });
      const secrets = await resolveSecrets(config.secrets, plan.network.allowed, {
        env: { [`${SECRET_VAR}_VALUE`]: secretValue },
        platform: process.platform,
        run: defaultRunner,
      });
      const capture = { stdout: "" };
      const code = await runSession(plan, {
        tty: false,
        log,
        secrets,
        input: escapeScript,
        capture,
        report: false,
      });
      out(capture.stdout);
      collect(capture.stdout, results);
      if (!capture.stdout.includes("escape: ")) {
        errors.push(`the ${mode} session did not run the checks (exit code ${code})`);
      }
      note(
        "T10",
        !capture.stdout.includes(secretValue),
        "the secret value is in the output of the guest",
      );

      // T15: no sandbox stays.
      const sandboxes = await msbRun(["ls", "--format", "json"], { capture: true });
      note(
        "T15",
        !sandboxes.stdout.includes(`"${project.sandboxName}"`),
        "the sandbox still exists",
      );
      if (mode === "rw") {
        // T16: the host folder is unchanged, and no volume stays.
        const hostFiles = await readdir(join(ws, "node_modules"));
        note(
          "T16",
          JSON.stringify(hostFiles) === '["host-marker.txt"]',
          `host node_modules: ${hostFiles.join(", ")}`,
        );
        const volumes = await msbRun(["volume", "ls", "--format", "json"], { capture: true });
        note("T16", !volumes.stdout.includes(volumePrefix(project.id)), "a volume still exists");
      }
    }

    // T18: replace a masked file on the host during a session.
    log("sandy test: T18 (a host-side change during a session)");
    const config = testConfig("ro", planHost, global);
    const scan = await scanSecrets(project.root, config);
    const plan = await planSession(loadedFor(config), {
      stateDir,
      cwd: ws,
      command: ["sleep", "120"],
      masks: scan.masks,
      emptyFile,
    });
    let markStarted: () => void = () => {};
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const session = runSession(plan, {
      tty: false,
      log,
      input: "",
      onStarted: () => markStarted(),
      report: false,
    });
    const first = await Promise.race([started.then(() => "started"), session.then(() => "ended")]);
    if (first === "started") {
      await Bun.sleep(1500);
      await writeFile(join(ws, ".env.tmp"), "TOKEN=SANDY-SELFTEST-SECRET-ROOT-NEW\n");
      await rename(join(ws, ".env.tmp"), join(ws, ".env"));
    }
    const code = await session;
    note(
      "T18",
      code === EXIT_HOST_CHANGE,
      `the session ended with exit code ${code}, expected ${EXIT_HOST_CHANGE}`,
    );
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  } finally {
    listener.stop(true);
    await rm(base, { recursive: true, force: true });
  }

  const result = summary(results, errors);
  out(result.text);
  return result.code;
}

/** The result table. A check that did not run is a failure. */
export function summary(
  results: ReadonlyMap<string, Status>,
  errors: readonly string[],
): { text: string; code: number } {
  const lines = Object.entries(DESCRIPTIONS).map(([id, description]) => {
    const status = results.get(id) ?? "FAIL";
    return `  ${status === "ok" ? "ok  " : "FAIL"}  ${id.padEnd(4)} ${description}${results.has(id) ? "" : " (not run)"}`;
  });
  const failed = Object.keys(DESCRIPTIONS).filter((id) => results.get(id) !== "ok");
  const text = [
    "",
    "sandy test: results",
    ...lines,
    ...errors.map((e) => `sandy test: error: ${e}`),
    failed.length === 0 && errors.length === 0
      ? "sandy test: all checks pass"
      : `sandy test: FAIL${failed.length > 0 ? `: ${failed.join(", ")}` : ""}`,
    "",
  ].join("\n");
  return { text, code: failed.length === 0 && errors.length === 0 ? 0 : 1 };
}
