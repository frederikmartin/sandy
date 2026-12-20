// One session: plan it, write the run files, start the sandbox, run the command, remove it.
import { chmod, lstat, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import managedConfig from "../base/managed-config.jsonc" with { type: "text" };
import { BUILD_ROOT_DISK, EMBEDDED_BASE, type SnapshotRef, snapshotRef } from "./base.ts";
import { ConfigError, type SessionConfig, sizeBytes } from "./config.ts";
import type { LoadedSession } from "./load.ts";
import { acquireLock } from "./lock.ts";
import { formatMsb, msb, msbCommand, msbRun } from "./msb.ts";
import { type NetworkPolicy, networkArgs, networkPolicy } from "./network.ts";
import type { Project } from "./project.ts";
import type { Mask } from "./scan.ts";
import { exportLine, msbEnvironment, type ResolvedSecrets, secretFlag } from "./secrets.ts";
import { recordInodes, watchInodes, watchPaths } from "./watch.ts";

export const GUEST_PLAN_DIR = "/home/node/.opencode/plan";
export const GUEST_MANAGED_CONFIG = "/etc/opencode/opencode.jsonc";
/** --standalone: one process with the environment of msb exec, which ends with the TUI. */
export const DEFAULT_COMMAND: readonly string[] = ["opencode", "--standalone"];

/** Environment for every session. The global config can add to it and change it. */
const BASE_ENV: Readonly<Record<string, string>> = {
  // Node.js does not read the system store. microsandbox puts its CA in this file.
  NODE_EXTRA_CA_CERTS: "/.msb/tls/ca.pem",
  // The Python package requests has its own CA list. microsandbox adds its CA to this bundle.
  REQUESTS_CA_BUNDLE: "/etc/ssl/certs/ca-certificates.crt",
};

export type Mount =
  | {
      type: "bind";
      source: string;
      target: string;
      readonly?: boolean;
      noexec?: boolean;
      nosuid?: boolean;
      nodev?: boolean;
      hostPermissions?: "mirror";
    }
  | { type: "tmpfs"; target: string; size: string; readonly?: boolean };

export interface SessionPlan {
  project: Project;
  config: SessionConfig;
  runId: string;
  runDir: string;
  sandboxfilePath: string;
  managedConfigPath: string;
  commandsPath: string;
  lockPath: string;
  /** Host directory for the plan files of this project */
  planDir: string;
  workdir: string;
  snapshot: SnapshotRef;
  masks: Mask[];
  /** Paths whose inode must not change during the session: the masks and their parents */
  watchPaths: string[];
  mounts: Mount[];
  env: Record<string, string>;
  network: NetworkPolicy;
  command: string[];
  /** msb create without the secret flags */
  createArgs: string[];
  /** Names of all configured secrets */
  secretNames: string[];
  /** --secret flags of all configured secrets, and the violation action */
  secretArgs: string[];
  rmArgs: string[];
}

export interface PlanOptions {
  stateDir: string;
  /** The start directory. It must be in the project. */
  cwd: string;
  command?: readonly string[];
  now?: Date;
  /** Secret masks from the workspace scan */
  masks?: readonly Mask[];
  /** The empty read-only host file that covers each masked file */
  emptyFile?: string;
}

/** Size of the empty tmpfs over a masked directory */
const DIR_MASK_SIZE = "1M";

/** The mounts that hide the secret files and directories. */
export function maskMounts(masks: readonly Mask[], emptyFile: string): Mount[] {
  return masks.map((m) =>
    m.kind === "dir"
      ? { type: "tmpfs", target: m.path, size: DIR_MASK_SIZE, readonly: true }
      : { type: "bind", source: emptyFile, target: m.path, readonly: true, nodev: true },
  );
}

/**
 * Create the empty file for the file masks, or repair it. Its content is what the agent sees
 * instead of a secret, so it must be an empty, read-only, regular file.
 */
export async function ensureEmptyFile(shareDir: string): Promise<string> {
  const path = join(shareDir, "empty");
  await mkdir(shareDir, { recursive: true, mode: 0o700 });
  const info = await lstat(path).catch(() => undefined);
  const valid = info?.isFile() === true && info.size === 0;
  if (!valid) {
    await rm(path, { recursive: true, force: true });
    await writeFile(path, "", { mode: 0o444 });
  }
  await chmod(path, 0o444);
  return path;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** A run ID such as sandy-app-1a2b3c4d-20261220-143005 (local time). */
export function runIdFor(sandboxName: string, now: Date): string {
  const date = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  return `${sandboxName}-${date}-${time}`;
}

const exists = (path: string): Promise<boolean> =>
  lstat(path).then(
    () => true,
    () => false,
  );

/** The root disk flag: none for the build size, the size for a larger disk, an error for a smaller one. */
export function rootDiskArgs(rootDisk: string): string[] {
  const want = sizeBytes(rootDisk);
  const built = sizeBytes(BUILD_ROOT_DISK);
  if (want < built) {
    throw new ConfigError(
      `resources.rootDisk ${rootDisk} is smaller than the base snapshot disk (${BUILD_ROOT_DISK}). A session can only make it larger.`,
    );
  }
  return want > built ? ["--root-disk", rootDisk] : [];
}

/** Plan a session from the loaded config. This function does not change files. */
export async function planSession(
  loaded: LoadedSession,
  options: PlanOptions,
): Promise<SessionPlan> {
  const { project, config } = loaded;
  const workdir = await realpath(options.cwd);
  const rel = relative(project.root, workdir);
  if (rel.startsWith("..") || rel.startsWith("/")) {
    throw new ConfigError(`the start directory ${workdir} is not in the project ${project.root}`);
  }
  // Each run has its own directory. Two runs in the same second get a number.
  const baseId = runIdFor(project.sandboxName, options.now ?? new Date());
  let runId = baseId;
  for (let n = 2; await exists(join(options.stateDir, "runs", runId)); n++)
    runId = `${baseId}-${n}`;
  const runDir = join(options.stateDir, "runs", runId);
  const managedConfigPath = join(runDir, "managed-config.jsonc");
  const planDir = join(config.plans.hostDir, project.id);
  const snapshot: SnapshotRef = {
    group: config.base.snapshot ?? snapshotRef(EMBEDDED_BASE).group,
    checkpoint: config.base.checkpoint ?? "base",
  };

  const workspace: Mount =
    config.workspace.mode === "ro"
      ? { type: "bind", source: project.root, target: project.root, readonly: true }
      : { type: "bind", source: project.root, target: project.root, hostPermissions: "mirror" };
  const masks = [...(options.masks ?? [])];
  if (masks.length > 0 && !options.emptyFile)
    throw new Error("planSession: masks need the empty file");
  const mounts: Mount[] = [
    workspace,
    ...maskMounts(masks, options.emptyFile ?? ""),
    // Plan files: a host directory outside the workspace, writable in both modes.
    {
      type: "bind",
      source: planDir,
      target: GUEST_PLAN_DIR,
      noexec: true,
      nosuid: true,
      nodev: true,
    },
    // Managed OpenCode config, read-only.
    {
      type: "bind",
      source: managedConfigPath,
      target: GUEST_MANAGED_CONFIG,
      readonly: true,
      nodev: true,
    },
  ];

  const sandboxfilePath = join(runDir, "Sandboxfile.yaml");
  const network = networkPolicy(config.network, config.presets);
  const createArgs = [
    "create",
    "--name",
    project.sandboxName,
    "--replace",
    "--from-snapshot",
    snapshot.group,
    "--checkpoint",
    snapshot.checkpoint,
    "--file",
    sandboxfilePath,
    ...rootDiskArgs(config.resources.rootDisk),
    ...networkArgs(network),
  ];
  // The flags of all configured secrets. A real session leaves out a secret without a value.
  const secretNames = Object.keys(config.secrets).sort();
  const secretArgs = secretNames.flatMap((name) => {
    const spec = config.secrets[name];
    return spec ? ["--secret", secretFlag(name, spec)] : [];
  });
  if (secretArgs.length > 0) secretArgs.push("--secret-violation-action", "block-and-log");

  return {
    project,
    config,
    runId,
    runDir,
    sandboxfilePath,
    managedConfigPath,
    commandsPath: join(runDir, "commands.sh"),
    lockPath: join(options.stateDir, "locks", `${project.id}.lock`),
    planDir,
    workdir,
    snapshot,
    masks,
    watchPaths: watchPaths(
      project.root,
      masks.map((m) => m.path),
    ),
    mounts,
    env: { ...BASE_ENV, ...config.env },
    network,
    command: [
      ...(options.command && options.command.length > 0 ? options.command : DEFAULT_COMMAND),
    ],
    createArgs,
    secretNames,
    secretArgs,
    rmArgs: ["rm", "-f", project.sandboxName],
  };
}

export function execArgs(plan: SessionPlan, tty: boolean): string[] {
  return ["exec", ...(tty ? ["-t"] : []), plan.project.sandboxName, "--", ...plan.command];
}

/** A YAML scalar. A JSON string is a valid YAML double-quoted scalar. */
const q = (value: string): string => JSON.stringify(value);

function renderMount(m: Mount): string[] {
  if (m.type === "tmpfs") {
    return [
      `  - tmpfs: { size: ${q(m.size)} }`,
      `    target: ${q(m.target)}`,
      ...(m.readonly ? ["    readonly: true"] : []),
    ];
  }
  return [
    `  - bind: ${q(m.source)}`,
    `    target: ${q(m.target)}`,
    ...(m.readonly ? ["    readonly: true"] : []),
    ...(m.noexec ? ["    noexec: true"] : []),
    ...(m.nosuid ? ["    nosuid: true"] : []),
    ...(m.nodev ? ["    nodev: true"] : []),
    ...(m.hostPermissions ? [`    host_permissions: ${q(m.hostPermissions)}`] : []),
  ];
}

/** The Sandboxfile. It contains no secret values. */
export function renderSandboxfile(plan: SessionPlan): string {
  const r = plan.config.resources;
  return [
    "# Generated by sandy. Contains no secret values.",
    `# Project: ${plan.project.root} (${plan.config.workspace.mode})`,
    `cpus: ${r.cpus}`,
    `memory: ${q(r.memory)}`,
    `max_duration: ${q(r.maxDuration)}`,
    `user: "node"`,
    `security: "restricted"`,
    `workdir: ${q(plan.workdir)}`,
    "env:",
    ...Object.entries(plan.env).map(([k, v]) => `  ${k}: ${q(v)}`),
    "mounts:",
    ...plan.mounts.flatMap(renderMount),
    "",
  ].join("\n");
}

/** The msb commands of a session as a shell script, to run by hand. */
export function renderCommands(plan: SessionPlan, tty: boolean): string {
  return [
    "#!/bin/sh",
    `# sandy run ${plan.runId}. Run these commands by hand to repeat the session.`,
    "set -e",
    "# The secret values come from their sources. This file holds no value.",
    ...plan.secretNames.flatMap((name) => {
      const spec = plan.config.secrets[name];
      return spec ? [exportLine(name, spec.source, process.platform)] : [];
    }),
    formatMsb([...plan.createArgs, ...plan.secretArgs]),
    formatMsb(execArgs(plan, tty)),
    formatMsb(plan.rmArgs),
    "",
  ].join("\n");
}

/** Write the run files and create the plan directory. */
export async function writeRunFiles(plan: SessionPlan, tty: boolean): Promise<void> {
  await mkdir(plan.runDir, { recursive: true, mode: 0o700 });
  await mkdir(plan.planDir, { recursive: true, mode: 0o700 });
  await writeFile(plan.sandboxfilePath, renderSandboxfile(plan), { mode: 0o600 });
  await writeFile(plan.managedConfigPath, managedConfig, { mode: 0o444 });
  await writeFile(plan.commandsPath, renderCommands(plan, tty), { mode: 0o700 });
}

export function startLine(plan: SessionPlan): string {
  const allow = plan.network.allowed.join(", ") || "nothing";
  return `sandy: ${plan.config.workspace.mode} session in ${plan.project.root} (${plan.project.sandboxName}), ${plan.masks.length} masks, network: ${allow}`;
}

/** Exit code when sandy stopped the sandbox because a masked path changed on the host */
export const EXIT_HOST_CHANGE = 3;
/** How often the inode check runs */
const WATCH_INTERVAL_MS = 250;

const SIGNALS = { SIGHUP: 1, SIGINT: 2, SIGTERM: 15 } as const;
type SignalName = keyof typeof SIGNALS;

export interface RunOptions {
  tty: boolean;
  log: (line: string) => void;
  /** The secret values and flags. Without it, the session starts without secrets. */
  secrets?: ResolvedSecrets;
}

/**
 * Save the system log of the sandbox to the run directory before msb rm deletes it.
 * It contains the secret violations (block-and-log), but no secret values.
 */
async function saveSandboxLog(plan: SessionPlan): Promise<void> {
  const logs = await msbRun(["logs", plan.project.sandboxName, "--source", "system"], {
    capture: true,
  });
  if (logs.code === 0)
    await writeFile(join(plan.runDir, "sandbox.log"), logs.stdout, { mode: 0o600 });
}

/** Check that the snapshot exists and that its integrity is correct. */
async function checkSnapshot(snapshot: SnapshotRef): Promise<void> {
  const verify = await msbRun(
    ["snap", "verify", snapshot.group, "--checkpoint", snapshot.checkpoint],
    {
      capture: true,
    },
  );
  if (verify.code === 0) return;
  const head = await msbRun(["snap", "head", snapshot.group], { capture: true });
  if (head.code !== 0)
    throw new Error(`the base snapshot ${snapshot.group} does not exist. Run \`sandy build\`.`);
  throw new Error(
    `the integrity check of the base snapshot ${snapshot.group} failed. Run \`sandy build --force\`.\n${verify.stderr.trim()}`,
  );
}

/**
 * Run a session: lock, write the run files, check the snapshot, create the sandbox, run the
 * command, and remove the sandbox at exit, on SIGINT, SIGTERM and SIGHUP, and after errors.
 * Returns the exit code of the command (128 + signal number after a signal).
 */
export async function runSession(plan: SessionPlan, options: RunOptions): Promise<number> {
  const lock = await acquireLock(plan.lockPath, plan.runId);
  let createStarted = false;
  let signal: SignalName | undefined;
  let exec: ReturnType<typeof Bun.spawn> | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  const onSignal = (name: SignalName) => () => {
    signal ??= name;
    if (exec && exec.exitCode === null) {
      exec.kill("SIGTERM");
      killTimer ??= setTimeout(() => exec?.kill("SIGKILL"), 5000);
    }
  };
  const handlers = Object.keys(SIGNALS).map((name) => {
    const handler = onSignal(name as SignalName);
    process.on(name as SignalName, handler);
    return [name as SignalName, handler] as const;
  });

  let changed: string[] | undefined;
  let stopWatch = () => {};

  try {
    await writeRunFiles(plan, options.tty);
    await checkSnapshot(plan.snapshot);
    if (signal) return 128 + SIGNALS[signal];

    // Record the inodes before the start, and stop the sandbox at once at the first change.
    stopWatch = watchInodes(await recordInodes(plan.watchPaths), WATCH_INTERVAL_MS, (paths) => {
      changed = paths;
      const names = paths.map((p) => relative(plan.project.root, p)).join(", ");
      options.log(
        `sandy: STOP: ${names} changed on the host during the session. The mask in the VM can be gone, so sandy stops the sandbox now.`,
      );
      void msbRun(plan.rmArgs, { capture: true });
      if (exec && exec.exitCode === null) exec.kill("SIGTERM");
    });

    options.log(startLine(plan));
    createStarted = true;
    try {
      // The secret values go only into the environment of msb create.
      const secrets = options.secrets ?? { values: {}, args: [], warnings: [] };
      await msb([...plan.createArgs, ...secrets.args], {
        capture: true,
        env: msbEnvironment(process.env, plan.secretNames, secrets.values),
      });
    } catch (error) {
      if (changed) return EXIT_HOST_CHANGE;
      throw error;
    }
    if (changed) return EXIT_HOST_CHANGE;
    if (signal) return 128 + SIGNALS[signal];

    exec = Bun.spawn([msbCommand(), ...execArgs(plan, options.tty)], {
      stdin: "inherit",
      stdout: "inherit",
      stderr: "inherit",
    });
    const code = await exec.exited;
    if (changed) return EXIT_HOST_CHANGE;
    return signal ? 128 + SIGNALS[signal] : code;
  } finally {
    stopWatch();
    if (killTimer) clearTimeout(killTimer);
    // Remove the sandbox after every start, also after an error or a signal.
    if (createStarted) {
      await saveSandboxLog(plan).catch(() => {});
      const removed = await msbRun(plan.rmArgs, { capture: true });
      options.log(
        removed.code === 0
          ? `sandy: sandbox ${plan.project.sandboxName} removed`
          : `sandy: check \`msb ls\`: removing ${plan.project.sandboxName} returned exit code ${removed.code}`,
      );
    }
    await lock.release();
    for (const [name, handler] of handlers) process.off(name, handler);
  }
}
