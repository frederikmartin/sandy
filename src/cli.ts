#!/usr/bin/env bun
// sandy: start OpenCode in a microsandbox microVM.

import { homedir } from "node:os";
import { parseArgs } from "node:util";
import pkg from "../package.json" with { type: "json" };
import { approvalItems, approvalStatus, approve, readApprovals } from "./approvals.ts";
import { buildBase } from "./base.ts";
import { applyProject, type Mode } from "./config.ts";
import { loadGlobal, loadProjectConfig, loadSession } from "./load.ts";
import { sandyPaths } from "./paths.ts";
import { resolveProject } from "./project.ts";
import { scanSecrets } from "./scan.ts";
import {
  ensureEmptyFile,
  planSession,
  renderCommands,
  renderSandboxfile,
  runSession,
  type SessionPlan,
  writeRunFiles,
} from "./session.ts";

const USAGE = `sandy ${pkg.version}

Usage:
  sandy [--ro | --rw] [--allow PATTERN]... [--dry-run] [-- COMMAND...]
                                      Start a session in this project (default: read-only,
                                      command: opencode --standalone). --allow adds a host
                                      for this session only. --dry-run writes the run files
                                      and prints them, but starts nothing.
  sandy build [--force] [--dry-run]   Build the base snapshot
  sandy approve                       Review and approve .sandy.jsonc of this project
  sandy --version                     Print the version
  sandy --help                        Print this help
`;

export interface Io {
  out(text: string): void;
  err(text: string): void;
  /** Ask a question and return the answer, or null at the end of the input. */
  ask(question: string): Promise<string | null>;
}

export interface Context {
  cwd: string;
  env: Record<string, string | undefined>;
  home: string;
  /** True if stdin and stdout are a terminal */
  tty: boolean;
}

const processIo: Io = {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
  ask: async (question) => prompt(question),
};

const processContext = (): Context => ({
  cwd: process.cwd(),
  env: process.env,
  home: homedir(),
  tty: Boolean(process.stdin.isTTY && process.stdout.isTTY),
});

const message = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export async function main(
  argv: readonly string[],
  io: Io = processIo,
  ctx: Context = processContext(),
): Promise<number> {
  const [first, ...rest] = argv;
  if (first === "--version" || first === "-V") {
    io.out(`${pkg.version}\n`);
    return 0;
  }
  if (first === "--help" || first === "-h") {
    io.out(USAGE);
    return 0;
  }
  if (first === "build") return build(rest, io, ctx);
  if (first === "approve") return approveCommand(rest, io, ctx);
  return session(argv, io, ctx);
}

export interface SessionArgs {
  mode?: Mode;
  allow: string[];
  dryRun: boolean;
  command: string[];
}

/** Parse the session arguments. The command comes after --. */
export function parseSessionArgs(args: readonly string[]): SessionArgs {
  const { values, positionals, tokens } = parseArgs({
    args: [...args],
    options: {
      ro: { type: "boolean", default: false },
      rw: { type: "boolean", default: false },
      allow: { type: "string", multiple: true, default: [] },
      "dry-run": { type: "boolean", default: false },
    },
    allowPositionals: true,
    strict: true,
    tokens: true,
  });
  const terminator = tokens.findIndex((t) => t.kind === "option-terminator");
  const early = tokens.find(
    (t, i) => t.kind === "positional" && (terminator < 0 || i < terminator),
  );
  if (early?.kind === "positional") {
    throw new Error(
      `unknown argument: ${early.value}. Put a command after --, for example: sandy -- zsh`,
    );
  }
  if (values.ro && values.rw) throw new Error("use either --ro or --rw");
  return {
    ...(values.ro ? { mode: "ro" as const } : values.rw ? { mode: "rw" as const } : {}),
    allow: values.allow,
    dryRun: values["dry-run"],
    command: positionals,
  };
}

function dryRunText(plan: SessionPlan, tty: boolean): string {
  return [
    "# sandy dry run: nothing was started.",
    `# Project:  ${plan.project.root} (${plan.project.id})`,
    `# Mode:     ${plan.config.workspace.mode}`,
    `# Snapshot: ${plan.snapshot.group} (checkpoint ${plan.snapshot.checkpoint})`,
    `# Masks:    ${plan.masks.length === 0 ? "none" : plan.masks.length}`,
    ...plan.masks.map((m) => `#   ${m.kind === "dir" ? `${m.rel}/` : m.rel}  (${m.reason})`),
    `# Network:  allow ${plan.network.allowed.join(", ") || "nothing"}`,
    ...(plan.network.denied.length > 0
      ? [`#           deny ${plan.network.denied.join(", ")}`]
      : []),
    ...(plan.config.network.presets.length > 0
      ? [`#           presets ${plan.config.network.presets.join(", ")}`]
      : []),
    `# Run dir:  ${plan.runDir}`,
    "",
    `# ---- ${plan.sandboxfilePath}`,
    renderSandboxfile(plan),
    `# ---- ${plan.commandsPath}`,
    renderCommands(plan, tty),
  ].join("\n");
}

async function session(args: readonly string[], io: Io, ctx: Context): Promise<number> {
  let parsed: SessionArgs;
  try {
    parsed = parseSessionArgs(args);
  } catch (error) {
    io.err(`sandy: ${message(error)}\n\n${USAGE}`);
    return 2;
  }
  try {
    const paths = sandyPaths(ctx.env, ctx.home);
    const loaded = await loadSession({
      cwd: ctx.cwd,
      paths,
      home: ctx.home,
      flags: { ...(parsed.mode ? { mode: parsed.mode } : {}), allow: parsed.allow },
    });
    const scan = await scanSecrets(loaded.project.root, loaded.config);
    for (const warning of scan.warnings) io.err(`sandy: warning: ${warning}\n`);
    const plan = await planSession(loaded, {
      stateDir: paths.state,
      cwd: ctx.cwd,
      command: parsed.command,
      masks: scan.masks,
      emptyFile: await ensureEmptyFile(paths.share),
    });
    if (parsed.dryRun) {
      await writeRunFiles(plan, ctx.tty);
      io.out(dryRunText(plan, ctx.tty));
      return 0;
    }
    return await runSession(plan, { tty: ctx.tty, log: (line) => io.err(`${line}\n`) });
  } catch (error) {
    io.err(`sandy: ${message(error)}\n`);
    return 1;
  }
}

async function build(args: readonly string[], io: Io, ctx: Context): Promise<number> {
  let force: boolean;
  let dryRun: boolean;
  try {
    const { values } = parseArgs({
      args: [...args],
      options: {
        force: { type: "boolean", default: false },
        "dry-run": { type: "boolean", default: false },
      },
      strict: true,
      allowPositionals: false,
    });
    force = values.force;
    dryRun = values["dry-run"];
  } catch (error) {
    io.err(`sandy build: ${message(error)}\n`);
    return 2;
  }
  try {
    await buildBase({
      stateDir: sandyPaths(ctx.env, ctx.home).state,
      force,
      dryRun,
      log: (line) => (dryRun ? io.out : io.err)(`${line}\n`),
    });
    return 0;
  } catch (error) {
    io.err(`sandy build: ${message(error)}\n`);
    return 1;
  }
}

async function approveCommand(args: readonly string[], io: Io, ctx: Context): Promise<number> {
  if (args.length > 0) {
    io.err(`sandy approve: unexpected argument: ${args[0]}\n`);
    return 2;
  }
  try {
    const paths = sandyPaths(ctx.env, ctx.home);
    const project = await resolveProject(ctx.cwd);
    const projectConfig = await loadProjectConfig(project.root);
    if (projectConfig.path === undefined) {
      io.out(`No .sandy.jsonc in ${project.root}. Nothing to approve.\n`);
      return 0;
    }
    // Find errors (for example a secret that the global config already has) before approval.
    applyProject(await loadGlobal(paths), projectConfig.data);

    const items = approvalItems(projectConfig.data);
    const status = approvalStatus(await readApprovals(paths.state), project.id, items);
    if (status.state === "not-needed") {
      io.out(`${projectConfig.path} only makes the rules stricter. Nothing to approve.\n`);
      return 0;
    }
    if (status.state === "approved") {
      io.out(`${projectConfig.path} is already approved (SHA-256 ${status.hash}).\n`);
      return 0;
    }

    const added = new Set(status.added);
    const lines = [
      `Project: ${project.root} (${project.id})`,
      `File:    ${projectConfig.path}`,
      "",
      "These settings make the rules less strict:",
      ...status.items.map((i) => (added.has(i) ? `  + ${i}  (new)` : `    ${i}`)),
      ...status.removed.map((i) => `  - ${i}  (removed since the last approval)`),
      "",
      `SHA-256: ${status.hash}`,
      "",
    ];
    io.out(`${lines.join("\n")}\n`);
    const answer = (await io.ask("Approve these settings? [y/N] "))?.trim().toLowerCase();
    if (answer !== "y" && answer !== "yes") {
      io.err("Not approved.\n");
      return 1;
    }
    await approve(paths.state, project.id, project.root, items);
    io.out("Approved.\n");
    return 0;
  } catch (error) {
    io.err(`sandy approve: ${message(error)}\n`);
    return 1;
  }
}

if (import.meta.main) {
  process.exit(await main(Bun.argv.slice(2)));
}
