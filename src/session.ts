// One session: plan it, write the run files, start the sandbox, run the command, remove it.
import { chmod, lstat, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { join, relative } from "node:path";
import managedConfig from "../base/managed-config.jsonc" with { type: "text" };
import { type BackupRecord, backupWorkspace } from "./backup.ts";
import { BUILD_ROOT_DISK, EMBEDDED_BASE, type SnapshotRef, snapshotRef } from "./base.ts";
import {
  ConfigError,
  type InstructionFile,
  type ModelChoice,
  modelRef,
  parseJsonc,
  type SessionConfig,
  sizeBytes,
} from "./config.ts";
import type { LoadedSession } from "./load.ts";
import { acquireLock } from "./lock.ts";
import { formatMsb, msb, msbCommand, msbRun } from "./msb.ts";
import { type NetworkPolicy, networkArgs, networkPolicy } from "./network.ts";
import type { Project } from "./project.ts";
import { buildReport, hashDir, type PreState, recordFiles } from "./report.ts";
import type { DependencyDir, Mask, ProtectedPath, ScanResult } from "./scan.ts";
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
  | { type: "tmpfs"; target: string; size: string; readonly?: boolean }
  /** An existing named volume (here: a VM-only disk volume over a dependency folder) */
  | { type: "named"; name: string; target: string };

/** A VM-only disk volume over a dependency folder (rw mode). */
export interface DependencyVolume {
  name: string;
  path: string;
  rel: string;
  /** True if sandy must create the folder on the host as the mount point */
  createMountPoint: boolean;
}

export interface SessionPlan {
  project: Project;
  config: SessionConfig;
  /** ~/.local/state/sandy */
  stateDir: string;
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
  /** rw mode: paths with a read-only mount */
  protectedPaths: ProtectedPath[];
  /** rw mode: VM-only disk volumes over the dependency folders */
  volumes: DependencyVolume[];
  /** Paths whose inode must not change during the session: masks, protected paths, parents */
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
  /** Host instruction files that exist, with their read-only place in the VM */
  instructions: InstructionFile[];
  /** Problems that do not stop the session, for example a missing instruction file */
  warnings: string[];
}

export interface PlanOptions {
  stateDir: string;
  /** The start directory. It must be in the project. */
  cwd: string;
  command?: readonly string[];
  now?: Date;
  /** Secret masks from the workspace scan */
  masks?: readonly Mask[];
  /** rw mode: protected paths from the workspace scan */
  protectedPaths?: readonly ProtectedPath[];
  /** rw mode: dependency folders from the workspace scan */
  dependencyDirs?: readonly DependencyDir[];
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

/** The volumes of a project are named <prefix><n>. */
export const volumePrefix = (projectId: string): string => `sandy-${projectId}-`;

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

/**
 * The instruction files that exist. A symbolic link (for example into a dotfiles repository)
 * is resolved, because the mount needs the file itself. A missing file gives a warning.
 */
export async function resolveInstructions(
  files: readonly InstructionFile[],
): Promise<{ instructions: InstructionFile[]; warnings: string[] }> {
  const instructions: InstructionFile[] = [];
  const warnings: string[] = [];
  for (const f of files) {
    const real = await realpath(f.source).catch(() => undefined);
    if (real === undefined) {
      warnings.push(
        `the instruction file ${f.entry} does not exist. The session starts without it.`,
      );
      continue;
    }
    if (!(await lstat(real)).isFile()) {
      throw new ConfigError(`instructions: ${f.entry} is not a file`);
    }
    instructions.push({ ...f, source: real });
  }
  return { instructions, warnings };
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
  const rw = config.workspace.mode === "rw";
  const { instructions, warnings } = await resolveInstructions(config.instructions);
  // rw mode: the protected paths are read-only, and each dependency folder gets an empty
  // VM-only disk volume. In ro mode, the whole workspace is read-only anyway.
  const protectedPaths = rw ? [...(options.protectedPaths ?? [])] : [];
  const volumes: DependencyVolume[] = rw
    ? (options.dependencyDirs ?? []).map((d, i) => ({
        name: `${volumePrefix(project.id)}${i + 1}`,
        path: d.path,
        rel: d.rel,
        createMountPoint: !d.exists,
      }))
    : [];
  const mounts: Mount[] = [
    workspace,
    ...protectedPaths.map(
      (p): Mount => ({ type: "bind", source: p.path, target: p.path, readonly: true, nodev: true }),
    ),
    ...volumes.map((v): Mount => ({ type: "named", name: v.name, target: v.path })),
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
    // Your global instruction files, read-only, at the same place in the home directory.
    ...instructions.map(
      (f): Mount => ({
        type: "bind",
        source: f.source,
        target: f.target,
        readonly: true,
        nodev: true,
      }),
    ),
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
    stateDir: options.stateDir,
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
    protectedPaths,
    volumes,
    // A host-side replacement removes a mask or a protected file mount in the guest.
    watchPaths: watchPaths(project.root, [
      ...masks.map((m) => m.path),
      ...protectedPaths.map((p) => p.path),
    ]),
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
    instructions,
    warnings,
  };
}

export function execArgs(plan: SessionPlan, tty: boolean): string[] {
  return ["exec", ...(tty ? ["-t"] : []), plan.project.sandboxName, "--", ...plan.command];
}

/** A YAML scalar. A JSON string is a valid YAML double-quoted scalar. */
const q = (value: string): string => JSON.stringify(value);

function renderMount(m: Mount): string[] {
  if (m.type === "named") return [`  - named: ${q(m.name)}`, `    target: ${q(m.target)}`];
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

/** The primary agents that OpenCode has. Subagents use the model and the effort of their parent. */
const PRIMARY_AGENTS = ["build", "plan"] as const;

/**
 * The managed OpenCode config of a session. Without a model, it is the embedded file. The root
 * "model" of OpenCode drops the effort, so the primary agents get the complete reference. The
 * root value applies to the other agents, for example the agents of the project.
 */
export function renderManagedConfig(model: ModelChoice | undefined): string {
  if (!model) return managedConfig;
  const config = parseJsonc("base/managed-config.jsonc", managedConfig) as {
    agents?: Record<string, object>;
  };
  const agents = { ...config.agents };
  for (const name of PRIMARY_AGENTS) agents[name] = { ...agents[name], model: modelRef(model) };
  const content = { ...config, model: modelRef({ id: model.id }), agents };
  return `// Generated by sandy: base/managed-config.jsonc and the model of this session.\n${JSON.stringify(content, null, 2)}\n`;
}

/** Write the run files and create the plan directory. */
export async function writeRunFiles(plan: SessionPlan, tty: boolean): Promise<void> {
  await mkdir(plan.runDir, { recursive: true, mode: 0o700 });
  await mkdir(plan.planDir, { recursive: true, mode: 0o700 });
  await writeFile(plan.sandboxfilePath, renderSandboxfile(plan), { mode: 0o600 });
  await writeFile(plan.managedConfigPath, renderManagedConfig(plan.config.model), { mode: 0o444 });
  await writeFile(plan.commandsPath, renderCommands(plan, tty), { mode: 0o700 });
}

export function startLine(plan: SessionPlan): string {
  const allow = plan.network.allowed.join(", ") || "nothing";
  const n = plan.instructions.length;
  const instructions = n === 0 ? "" : `${n} instruction ${n === 1 ? "file" : "files"}, `;
  const model = plan.config.model ? `model ${modelRef(plan.config.model)}, ` : "";
  return `sandy: ${plan.config.workspace.mode} session in ${plan.project.root} (${plan.project.sandboxName}), ${model}${plan.masks.length} masks, ${instructions}network: ${allow}`;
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
  /** The workspace scan before the session, for the report */
  scanBefore?: ScanResult;
  /** Scan the workspace again after the session (rw mode), for the report */
  rescan?: () => Promise<ScanResult>;
  /** Text for the standard input of the command. Without it, the command gets the terminal. */
  input?: string;
  /** If given, the standard output of the command goes here, not to the terminal. */
  capture?: { stdout: string };
  /** Called when the sandbox runs, before the command starts */
  onStarted?: () => void;
  /** Print and save the session report, and show the undo command (default: true) */
  report?: boolean;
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

/**
 * Remove the volumes of this project from earlier sessions (a crash can leave them). The lock
 * makes sure that no other session of this project uses them.
 */
export async function removeStaleVolumes(projectId: string): Promise<string[]> {
  const list = await msbRun(["volume", "ls", "--format", "json"], { capture: true });
  if (list.code !== 0) return [];
  let volumes: { name?: unknown }[];
  try {
    volumes = JSON.parse(list.stdout);
  } catch {
    return []; // no volumes: msb prints a message instead of JSON
  }
  const stale = volumes
    .map((v) => v.name)
    .filter((n): n is string => typeof n === "string" && n.startsWith(volumePrefix(projectId)));
  for (const name of stale) await msbRun(["volume", "rm", name], { capture: true });
  return stale;
}

/** Create the mount points on the host and the empty disk volumes. */
async function createVolumes(plan: SessionPlan): Promise<void> {
  for (const v of plan.volumes) {
    if (v.createMountPoint) await mkdir(v.path, { recursive: true });
    await msb(
      ["volume", "create", v.name, "--kind", "disk", "--size", plan.config.workspace.vmOnlySize],
      { capture: true },
    );
  }
}

/** The root directory of a new ext4 volume belongs to root. Give it to the sandbox user. */
async function chownVolumes(plan: SessionPlan): Promise<void> {
  if (plan.volumes.length === 0) return;
  await msb(
    [
      "exec",
      "--user",
      "root",
      plan.project.sandboxName,
      "--",
      "chown",
      "node:node",
      ...plan.volumes.map((v) => v.path),
    ],
    { capture: true },
  );
}

/** True if msb lists a sandbox with this name (also if the list fails: assume the worst). */
async function sandboxExists(name: string): Promise<boolean> {
  const list = await msbRun(["ls", "--format", "json"], { capture: true });
  if (list.code !== 0) return true;
  try {
    const entries: unknown = JSON.parse(list.stdout);
    return Array.isArray(entries) && entries.some((e) => (e as { name?: unknown }).name === name);
  } catch {
    return true;
  }
}

/** Check that the snapshot exists and that its integrity is correct. */
export async function checkSnapshot(snapshot: SnapshotRef): Promise<void> {
  const verify = await msbRun(
    ["snap", "verify", snapshot.group, "--checkpoint", snapshot.checkpoint],
    {
      capture: true,
    },
  );
  if (verify.code === 0) return;
  // A broken msb (for example a version manager shim without a version) is not a missing snapshot.
  const version = await msbRun(["--version"], { capture: true });
  if (version.code !== 0) {
    throw new Error(
      `\`${msbCommand()} --version\` failed: ${(version.stderr || version.stdout).trim().split("\n")[0]}. Set SANDY_MSB to the path of msb, or run \`sandy doctor\`.`,
    );
  }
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
  let watchRemoval: Promise<unknown> | undefined;
  let stopWatch = () => {};
  let volumesStarted = false;
  let backup: BackupRecord | undefined;
  let pre: PreState | undefined;
  const rw = plan.config.workspace.mode === "rw";
  const reportSkip = [...plan.config.workspace.skipScan, ...plan.config.workspace.vmOnlyDirs];

  try {
    await writeRunFiles(plan, options.tty);
    await checkSnapshot(plan.snapshot);
    if (signal) return 128 + SIGNALS[signal];

    if (plan.config.workspace.mode === "rw") {
      const stale = await removeStaleVolumes(plan.project.id);
      if (stale.length > 0) options.log(`sandy: removed old volumes: ${stale.join(", ")}`);
      // The backup comes first: an rw session without a backup does not start.
      backup = await backupWorkspace({
        stateDir: plan.stateDir,
        projectId: plan.project.id,
        workspace: plan.project.root,
        runId: plan.runId,
        runDir: plan.runDir,
        excludeDirs: plan.config.workspace.vmOnlyDirs,
      });
      // Without a report (sandy test), the undo hint is also left out: the state goes away.
      options.log(
        options.report === false
          ? `sandy: backup ${backup.pre.slice(0, 12)}`
          : `sandy: backup ${backup.pre.slice(0, 12)}. To undo this session: sandy restore ${plan.runId}`,
      );
      volumesStarted = true;
      await createVolumes(plan);
    }
    // The state for the report: code and dependency files (rw mode) and the plan files.
    pre = {
      files: rw ? await recordFiles(plan.project.root, reportSkip) : new Map(),
      plans: await hashDir(plan.planDir),
    };
    if (signal) return 128 + SIGNALS[signal];

    // Record the inodes before the start, and stop the sandbox at once at the first change.
    stopWatch = watchInodes(await recordInodes(plan.watchPaths), WATCH_INTERVAL_MS, (paths) => {
      changed = paths;
      const names = paths.map((p) => relative(plan.project.root, p)).join(", ");
      options.log(
        `sandy: STOP: ${names} changed on the host during the session. The mask in the VM can be gone, so sandy stops the sandbox now.`,
      );
      watchRemoval = msbRun(plan.rmArgs, { capture: true });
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
    await chownVolumes(plan);
    options.onStarted?.();

    exec = Bun.spawn([msbCommand(), ...execArgs(plan, options.tty)], {
      stdin: options.input === undefined ? "inherit" : new Blob([options.input]),
      stdout: options.capture ? "pipe" : "inherit",
      stderr: "inherit",
    });
    const output =
      exec.stdout instanceof ReadableStream ? new Response(exec.stdout).text() : undefined;
    const code = await exec.exited;
    if (options.capture && output) options.capture.stdout = await output;
    if (changed) return EXIT_HOST_CHANGE;
    return signal ? 128 + SIGNALS[signal] : code;
  } finally {
    stopWatch();
    if (killTimer) clearTimeout(killTimer);
    // Remove the sandbox after every start, also after an error or a signal.
    if (createStarted) {
      // After a host-side change, the watch removes the sandbox (and its log) at once.
      if (watchRemoval) await watchRemoval.catch(() => {});
      else await saveSandboxLog(plan).catch(() => {});
      const removed = await msbRun(plan.rmArgs, { capture: true });
      const gone = removed.code === 0 || !(await sandboxExists(plan.project.sandboxName));
      options.log(
        gone
          ? `sandy: sandbox ${plan.project.sandboxName} removed`
          : `sandy: check \`msb ls\`: removing ${plan.project.sandboxName} returned exit code ${removed.code}`,
      );
    }
    // The volumes come after the sandbox: msb does not remove a volume that a sandbox uses.
    if (volumesStarted) {
      for (const v of plan.volumes) {
        const r = await msbRun(["volume", "rm", v.name], { capture: true });
        if (r.code !== 0) options.log(`sandy: check \`msb volume ls\`: removing ${v.name} failed`);
      }
    }
    if (createStarted && pre && options.report !== false) {
      try {
        const text = await buildReport({
          runId: plan.runId,
          mode: plan.config.workspace.mode,
          root: plan.project.root,
          planDir: plan.planDir,
          skip: reportSkip,
          pre,
          ...(backup ? { backup } : {}),
          ...(options.scanBefore ? { scanBefore: options.scanBefore } : {}),
          ...(rw && options.rescan ? { scanAfter: await options.rescan() } : {}),
        });
        if (text) {
          await writeFile(join(plan.runDir, "report.txt"), text, { mode: 0o600 });
          options.log(`\n${text.trimEnd()}`);
        }
      } catch (error) {
        options.log(
          `sandy: the session report failed: ${error instanceof Error ? error.message : error}`,
        );
      }
    }
    await lock.release();
    for (const [name, handler] of handlers) process.off(name, handler);
  }
}
