// Build and check the base snapshot. The snapshot holds the tools (OpenCode, Claude Code,
// Bun), so each session starts fast and clean, and needs no network for installs.
import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import claudeKey from "../base/claude-code.asc" with { type: "text" };
import prepareScript from "../base/prepare.sh" with { type: "text" };
import verifyScript from "../base/verify.sh" with { type: "text" };
import versionsText from "../base/versions.conf" with { type: "text" };
import { formatMsb, msb, msbRun } from "./msb.ts";

/** The files in base/ that define the snapshot. */
export interface BaseFiles {
  versions: string;
  prepare: string;
  verify: string;
  claudeKey: string;
}

/** The files from base/, embedded in the sandy binary. */
export const EMBEDDED_BASE: BaseFiles = {
  versions: versionsText,
  prepare: prepareScript,
  verify: verifyScript,
  claudeKey,
};

export interface BaseVersions {
  baseImage: string;
  opencode: string;
  claudeCode: string;
  bun: string;
}

const KEYS = {
  BASE_IMAGE: "baseImage",
  OPENCODE_VERSION: "opencode",
  CLAUDE_CODE_VERSION: "claudeCode",
  BUN_VERSION: "bun",
} as const satisfies Record<string, keyof BaseVersions>;

const EXACT_VERSION = /^\d+\.\d+\.\d+$/;
const PINNED_IMAGE = /^[a-z0-9][a-z0-9._/-]*:[A-Za-z0-9._-]+@sha256:[a-f0-9]{64}$/;

/** Parse lines in the form KEY=VALUE. Empty lines and lines that start with # are ignored. */
export function parseKeyValues(text: string): Map<string, string> {
  const values = new Map<string, string>();
  for (const [index, raw] of text.split("\n").entries()) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    const match = /^([A-Z][A-Z0-9_]*)=(\S+)$/.exec(line);
    if (!match?.[1] || !match[2])
      throw new Error(`versions.conf line ${index + 1}: expected KEY=VALUE`);
    if (values.has(match[1]))
      throw new Error(`versions.conf line ${index + 1}: ${match[1]} is repeated`);
    values.set(match[1], match[2]);
  }
  return values;
}

/** Parse versions.conf. Every version must be exact, and the image must have a digest. */
export function parseVersions(text: string): BaseVersions {
  const values = parseKeyValues(text);
  for (const key of values.keys()) {
    if (!(key in KEYS)) throw new Error(`versions.conf: unknown key ${key}`);
  }
  const get = (key: keyof typeof KEYS): string => {
    const value = values.get(key);
    if (value === undefined) throw new Error(`versions.conf: ${key} is missing`);
    return value;
  };
  const versions: BaseVersions = {
    baseImage: get("BASE_IMAGE"),
    opencode: get("OPENCODE_VERSION"),
    claudeCode: get("CLAUDE_CODE_VERSION"),
    bun: get("BUN_VERSION"),
  };
  if (!PINNED_IMAGE.test(versions.baseImage)) {
    throw new Error("versions.conf: BASE_IMAGE must be name:tag@sha256:<digest>");
  }
  for (const key of ["OPENCODE_VERSION", "CLAUDE_CODE_VERSION", "BUN_VERSION"] as const) {
    if (!EXACT_VERSION.test(get(key)))
      throw new Error(`versions.conf: ${key} must be an exact version`);
  }
  return versions;
}

export interface SnapshotRef {
  /** Snapshot group, for example sandy-base-oc2.6.4-cc2.1.353-1a2b3c4d */
  group: string;
  /** Checkpoint in the group */
  checkpoint: string;
}

/**
 * The snapshot name for a set of base files. The hash covers all files, so a change in a
 * script makes a new name. msb binds a snapshot group to its source sandbox, so a rebuild
 * cannot append a checkpoint to an old group. Each build needs a new group.
 */
export function snapshotRef(files: BaseFiles): SnapshotRef {
  const v = parseVersions(files.versions);
  const hash = createHash("sha256");
  for (const part of [files.versions, files.prepare, files.verify, files.claudeKey]) {
    hash.update(`${part.length}\n${part}`);
  }
  const short = hash.digest("hex").slice(0, 8);
  return { group: `sandy-base-oc${v.opencode}-cc${v.claudeCode}-${short}`, checkpoint: "base" };
}

/** Environment for prepare.sh and verify.sh. */
export function scriptEnv(v: BaseVersions): string[] {
  return [
    `OPENCODE_VERSION=${v.opencode}`,
    `CLAUDE_CODE_VERSION=${v.claudeCode}`,
    `BUN_VERSION=${v.bun}`,
  ];
}

/** Root disk size of the build sandbox. A session can make the disk larger, not smaller. */
export const BUILD_ROOT_DISK = "16G";
export const BUILD_SANDBOX = "sandy-build";
export const CHECK_SANDBOX = "sandy-build-check";
const KEY_TARGET = "/etc/apt/keyrings/claude-code.asc";

export interface Step {
  title: string;
  args: string[];
  /** Script for the standard input, and its name for the output */
  input?: { name: string; text: string };
  /** Measure and print the time of this step */
  timed?: boolean;
}

/** The msb commands for one build. `keyPath` is the host path of the Claude Code key. */
export function buildSteps(files: BaseFiles, ref: SnapshotRef, keyPath: string): Step[] {
  const v = parseVersions(files.versions);
  const env = scriptEnv(v);
  return [
    {
      title: "Prepare the build sandbox (open network, no secrets)",
      args: [
        "run",
        "--name",
        BUILD_SANDBOX,
        "--replace",
        "--cpus",
        "4",
        "--memory",
        "4G",
        "--root-disk",
        BUILD_ROOT_DISK,
        ...env.flatMap((e) => ["-e", e]),
        "--mkdir",
        "/etc/apt/keyrings",
        "--copy-file",
        `${keyPath}:${KEY_TARGET}`,
        v.baseImage,
        "--",
        "sh",
        "-s",
      ],
      input: { name: "base/prepare.sh", text: files.prepare },
    },
    {
      title: "Create the snapshot",
      args: [
        "snap",
        "create",
        ref.group,
        "--name",
        ref.checkpoint,
        "--sandbox",
        BUILD_SANDBOX,
        "--integrity",
      ],
    },
    {
      title: "Verify the snapshot integrity",
      args: ["snap", "verify", ref.group, "--checkpoint", ref.checkpoint],
    },
    { title: "Remove the build sandbox", args: ["rm", "-f", BUILD_SANDBOX] },
    {
      title: "Start a worker from the snapshot (no network)",
      args: [
        "create",
        "--from-snapshot",
        ref.group,
        "--checkpoint",
        ref.checkpoint,
        "--name",
        CHECK_SANDBOX,
        "--replace",
        "--user",
        "node",
        "--security",
        "restricted",
        "--no-net",
      ],
      timed: true,
    },
    {
      title: "Run base/verify.sh in the worker",
      args: ["exec", CHECK_SANDBOX, "--", "env", ...env, "sh", "-s"],
      input: { name: "base/verify.sh", text: files.verify },
    },
    { title: "Remove the worker", args: ["rm", "-f", CHECK_SANDBOX] },
  ];
}

/** Show a step as a shell line. */
export function formatStep(step: Step): string {
  const line = formatMsb(step.args);
  return step.input ? `${line} < ${step.input.name}` : line;
}

export interface BuildOptions {
  stateDir: string;
  force: boolean;
  dryRun: boolean;
  files?: BaseFiles;
  log?: (line: string) => void;
}

/** Check if the snapshot exists and its integrity is correct. */
export async function snapshotReady(ref: SnapshotRef): Promise<boolean> {
  const result = await msbRun(["snap", "verify", ref.group, "--checkpoint", ref.checkpoint], {
    capture: true,
  });
  return result.code === 0;
}

/** Build the base snapshot. Returns the snapshot reference. */
export async function buildBase(options: BuildOptions): Promise<SnapshotRef> {
  const files = options.files ?? EMBEDDED_BASE;
  const log = options.log ?? ((line: string) => process.stderr.write(`${line}\n`));
  const ref = snapshotRef(files);
  const buildDir = join(options.stateDir, "build");
  const keyPath = join(buildDir, "claude-code.asc");
  const steps = buildSteps(files, ref, keyPath);

  if (options.dryRun) {
    log(`# snapshot: ${ref.group} (checkpoint ${ref.checkpoint})`);
    log(`# ${keyPath} gets the embedded base/claude-code.asc`);
    for (const step of steps) log(`# ${step.title}\n${formatStep(step)}`);
    return ref;
  }

  if (await snapshotReady(ref)) {
    if (!options.force) {
      log(`sandy: snapshot ${ref.group} exists and is verified. Use --force to build it again.`);
      return ref;
    }
    log(`sandy: remove the old snapshot ${ref.group}`);
    await msb(["snap", "rm", ref.group, "--all"]);
  }

  await mkdir(buildDir, { recursive: true, mode: 0o700 });
  await writeFile(keyPath, files.claudeKey, { mode: 0o644 });

  let snapshotCreated = false;
  try {
    for (const step of steps) {
      log(`sandy: ${step.title}`);
      const started = performance.now();
      await msb(step.args, step.input ? { input: step.input.text } : {});
      if (step.args[0] === "snap" && step.args[1] === "create") snapshotCreated = true;
      if (step.timed)
        log(`sandy: ${step.title}: ${((performance.now() - started) / 1000).toFixed(1)} s`);
    }
  } catch (error) {
    // A snapshot that failed a later check must not stay. Otherwise the next build
    // finds it with correct integrity and uses it.
    if (snapshotCreated) {
      log(`sandy: remove the snapshot ${ref.group}, because a check failed`);
      await msbRun(["snap", "rm", ref.group, "--all"], { capture: true });
    }
    throw error;
  } finally {
    // Remove the sandboxes also after an error. A missing sandbox is not an error here.
    for (const name of [BUILD_SANDBOX, CHECK_SANDBOX]) {
      await msbRun(["rm", "-f", name], { capture: true });
    }
  }
  log(`sandy: snapshot ${ref.group} (checkpoint ${ref.checkpoint}) is ready`);
  return ref;
}
