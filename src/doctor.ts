// `sandy doctor`: check the setup of sandy and find sandboxes and volumes that old sessions left.
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { approvalItems, approvalStatus, readApprovals } from "./approvals.ts";
import { EMBEDDED_BASE, snapshotRef } from "./base.ts";
import {
  applyProject,
  GLOBAL_CONFIG_FILE,
  type InstructionFile,
  toSessionConfig,
} from "./config.ts";
import { loadGlobal, loadProjectConfig } from "./load.ts";
import { liveOwner } from "./lock.ts";
import { msbCommand, msbRun } from "./msb.ts";
import type { SandyPaths } from "./paths.ts";
import { resolveProject } from "./project.ts";
import { readSource, type SecretContext } from "./secrets.ts";
import { resolveInstructions } from "./session.ts";

export type Level = "ok" | "warn" | "FAIL";

export interface Finding {
  level: Level;
  text: string;
}

export interface DoctorOptions {
  paths: SandyPaths;
  cwd: string;
  home: string;
  /** Remove the sandboxes and volumes of sessions that do not run any more */
  clean: boolean;
  secrets: SecretContext;
  out: (text: string) => void;
}

/** A session sandbox is `sandy-<project-id>`, a volume is `sandy-<project-id>-<n>`. */
const SESSION_SANDBOX = /^sandy-(.+-[0-9a-f]{8})$/;
const SESSION_VOLUME = /^sandy-(.+-[0-9a-f]{8})-\d+$/;
const BUILD_SANDBOX = /^sandy-build(-check)?$/;
/** msb leaves these sandboxes when a resize of the root disk fails */
const STAGE_SANDBOX = /^archive-stage-/;

interface Listed {
  name: string;
  status?: string;
}

async function listJson(args: string[]): Promise<Listed[] | undefined> {
  const r = await msbRun([...args, "--format", "json"], { capture: true });
  if (r.code !== 0) return undefined;
  try {
    const data: unknown = JSON.parse(r.stdout);
    if (!Array.isArray(data)) return [];
    return data
      .map((d) => d as { name?: unknown; status?: unknown })
      .filter((d) => typeof d.name === "string")
      .map((d) => ({
        name: d.name as string,
        ...(typeof d.status === "string" ? { status: d.status } : {}),
      }));
  } catch {
    return []; // no entries: msb prints a message instead of JSON
  }
}

const message = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

const exists = (path: string) =>
  lstat(path).then(
    () => true,
    () => false,
  );

export async function doctor(options: DoctorOptions): Promise<number> {
  const { paths, out } = options;
  const findings: Finding[] = [];
  const add = (level: Level, text: string) => {
    findings.push({ level, text });
    out(`  ${level.padEnd(4)}  ${text}\n`);
  };
  out("sandy doctor\n");

  // microsandbox
  let msbOk = false;
  try {
    const version = await msbRun(["--version"], { capture: true });
    if (version.code === 0) {
      msbOk = true;
      add("ok", `${version.stdout.trim()} (${msbCommand()})`);
    } else add("FAIL", `\`${msbCommand()} --version\` failed: ${version.stderr.trim()}`);
  } catch (error) {
    add("FAIL", `msb not found (${message(error)}). Install microsandbox, or set SANDY_MSB.`);
  }
  if (msbOk) {
    const check = await msbRun(["doctor"], { capture: true });
    if (check.code === 0) add("ok", "msb doctor");
    else
      add(
        "FAIL",
        `msb doctor: ${(check.stdout + check.stderr).trim().split("\n").slice(-3).join(" ")}`,
      );
  }

  // The global config and the base snapshot
  let snapshotGroup = snapshotRef(EMBEDDED_BASE).group;
  let secrets: Record<string, { source: string }> = {};
  let instructions: InstructionFile[] = [];
  try {
    const global = await loadGlobal(paths);
    const config = toSessionConfig(global, {}, {}, options.home);
    snapshotGroup = config.base.snapshot ?? snapshotGroup;
    secrets = config.secrets;
    instructions = config.instructions;
    const file = join(paths.config, GLOBAL_CONFIG_FILE);
    add("ok", (await exists(file)) ? `config ${file}` : `config: no ${file}, the defaults apply`);
  } catch (error) {
    add("FAIL", `config: ${message(error)}`);
  }
  if (msbOk) {
    const verify = await msbRun(["snap", "verify", snapshotGroup, "--checkpoint", "base"], {
      capture: true,
    });
    if (verify.code === 0) add("ok", `base snapshot ${snapshotGroup}`);
    else {
      const head = await msbRun(["snap", "head", snapshotGroup], { capture: true });
      add(
        "FAIL",
        head.code === 0
          ? `base snapshot ${snapshotGroup}: the integrity check failed. Run \`sandy build --force\`.`
          : `base snapshot ${snapshotGroup} does not exist. Run \`sandy build\`.`,
      );
    }
  }

  // The empty file for the masks. A session creates it again if it is not correct.
  const emptyFile = join(paths.share, "empty");
  const info = await lstat(emptyFile).catch(() => undefined);
  if (!info) add("ok", `${emptyFile} does not exist yet. The next session creates it.`);
  else if (info.isFile() && info.size === 0 && (info.mode & 0o777) === 0o444) {
    add("ok", `empty file ${emptyFile}`);
  } else {
    add(
      "warn",
      `${emptyFile} is not an empty read-only file (size ${info.size}, mode ${(info.mode & 0o777).toString(8)}). The next session replaces it.`,
    );
  }

  // The secrets. Command sources are not run: they can ask for input.
  for (const [name, spec] of Object.entries(secrets).sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (spec.source.startsWith("command:")) {
      add("ok", `secret ${name}: ${spec.source} (not run by sandy doctor)`);
      continue;
    }
    try {
      const value = await readSource(spec.source, options.secrets);
      if (value) add("ok", `secret ${name}: found in ${spec.source}`);
      else {
        const hint =
          name === "CLAUDE_CODE_OAUTH_TOKEN"
            ? " Run `claude setup-token`, then `sandy token set claude`."
            : spec.source.startsWith("keychain:")
              ? ` Run \`sandy token set ${name}\`.`
              : "";
        add("warn", `secret ${name}: not found in ${spec.source}.${hint}`);
      }
    } catch (error) {
      add("warn", `secret ${name}: ${message(error)}`);
    }
  }

  // The instruction files that the VM gets read-only
  try {
    const resolved = await resolveInstructions(instructions);
    for (const f of resolved.instructions)
      add("ok", `instruction file ${f.entry} -> ${f.target} (read-only)`);
    for (const w of resolved.warnings) add("warn", w);
  } catch (error) {
    add("FAIL", message(error));
  }

  // The project in the current directory
  try {
    const project = await resolveProject(options.cwd);
    const projectConfig = await loadProjectConfig(project.root);
    if (projectConfig.path === undefined) {
      add("ok", `project ${project.root} (${project.id}): no .sandy.jsonc`);
    } else {
      applyProject(await loadGlobal(paths), projectConfig.data);
      const status = approvalStatus(
        await readApprovals(paths.state),
        project.id,
        approvalItems(projectConfig.data),
      );
      if (status.state === "needs-approval") {
        add(
          "warn",
          `project ${project.root}: .sandy.jsonc is not approved. Run \`sandy approve\`.`,
        );
      } else if (status.state === "approved") {
        add("ok", `project ${project.root}: .sandy.jsonc is approved`);
      } else add("ok", `project ${project.root}: .sandy.jsonc only makes the rules stricter`);
    }
  } catch (error) {
    add("FAIL", `project: ${message(error)}`);
  }

  // Sandboxes and volumes that old sessions left
  if (msbOk) {
    const running = async (projectId: string) =>
      liveOwner(join(paths.state, "locks", `${projectId}.lock`));
    const sandboxes = (await listJson(["ls"])) ?? [];
    const volumes = (await listJson(["volume", "ls"])) ?? [];
    let stale = 0;
    for (const s of sandboxes) {
      const id = SESSION_SANDBOX.exec(s.name)?.[1];
      if (id) {
        const owner = await running(id);
        if (owner) add("ok", `sandbox ${s.name}: a session runs (PID ${owner.pid})`);
        else if (options.clean) {
          const r = await msbRun(["rm", "-f", s.name], { capture: true });
          add(
            r.code === 0 ? "ok" : "FAIL",
            `sandbox ${s.name}: ${r.code === 0 ? "removed" : `remove failed: ${r.stderr.trim()}`}`,
          );
        } else {
          stale++;
          add("warn", `sandbox ${s.name} (${s.status ?? "unknown"}): no session runs for it`);
        }
      } else if (BUILD_SANDBOX.test(s.name)) {
        add(
          "warn",
          `sandbox ${s.name} (${s.status ?? "unknown"}): from \`sandy build\`. If no build runs: msb rm -f ${s.name}`,
        );
      } else if (STAGE_SANDBOX.test(s.name)) {
        add(
          "warn",
          `sandbox ${s.name} (${s.status ?? "unknown"}): msb left it after a failed resize of the root disk. Check it, then: msb rm -f ${s.name}`,
        );
      }
    }
    for (const v of volumes) {
      const id = SESSION_VOLUME.exec(v.name)?.[1];
      if (!id) continue;
      const owner = await running(id);
      if (owner) add("ok", `volume ${v.name}: a session runs (PID ${owner.pid})`);
      else if (options.clean) {
        const r = await msbRun(["volume", "rm", v.name], { capture: true });
        add(
          r.code === 0 ? "ok" : "FAIL",
          `volume ${v.name}: ${r.code === 0 ? "removed" : `remove failed: ${r.stderr.trim()}`}`,
        );
      } else {
        stale++;
        add("warn", `volume ${v.name}: no session runs for it`);
      }
    }
    if (stale > 0)
      out(
        `\nRun \`sandy doctor --clean\` to remove the ${stale} sandboxes and volumes of old sessions.\n`,
      );
  }

  const failed = findings.filter((f) => f.level === "FAIL").length;
  const warned = findings.filter((f) => f.level === "warn").length;
  out(
    failed > 0
      ? `\nsandy doctor: ${failed} problems, ${warned} warnings\n`
      : `\nsandy doctor: no problems${warned > 0 ? `, ${warned} warnings` : ""}\n`,
  );
  return failed > 0 ? 1 : 0;
}
