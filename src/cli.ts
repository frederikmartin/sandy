#!/usr/bin/env bun
// sandy: start OpenCode in a microsandbox microVM.

import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import pkg from "../package.json" with { type: "json" };
import { approvalItems, approvalStatus, approve, readApprovals } from "./approvals.ts";
import { applyRestore, planRestore, readBackupRecord } from "./backup.ts";
import { buildBase } from "./base.ts";
import {
  applyProject,
  EFFORTS,
  type Effort,
  type Mode,
  modelRef,
  parseEffortFlag,
  parseModelFlag,
} from "./config.ts";
import { doctor } from "./doctor.ts";
import { loadGlobal, loadProjectConfig, loadSession } from "./load.ts";
import { sandyPaths } from "./paths.ts";
import { resolveProject } from "./project.ts";
import { scanSecrets } from "./scan.ts";
import {
  normalizeToken,
  processSecretContext,
  readSource,
  resolveSecrets,
  type SecretContext,
  storeKeychain,
} from "./secrets.ts";
import { selfTest } from "./selftest.ts";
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
  sandy [--ro | --rw] [--allow PATTERN]... [--model MODEL] [--effort EFFORT]
        [--dry-run] [-- COMMAND...]
                                      Start a session in this project (default: read-only,
                                      command: opencode --standalone). --allow adds a host
                                      for this session only. --model (for example opus) and
                                      --effort (${EFFORTS.join(", ")})
                                      set the default model for this session. --dry-run
                                      writes the run files and prints them, but starts
                                      nothing.
  sandy build [--force] [--dry-run]   Build the base snapshot
  sandy approve                       Review and approve .sandy.jsonc of this project
  sandy token set claude              Store the token of \`claude setup-token\` in the Keychain.
                                      Paste it, or pipe it: pbpaste | sandy token set claude
  sandy token set NAME                Store the value of another keychain: secret
  sandy restore RUN-ID                Undo an rw session: restore the backup from its start
  sandy test                          Run the security checks in real sandboxes (ro and rw)
                                      with a test workspace. Your files and token are not used.
  sandy doctor [--clean]              Check the setup. --clean removes the sandboxes and
                                      volumes of sessions that do not run any more.
  sandy --version                     Print the version
  sandy --help                        Print this help
`;

export interface Io {
  out(text: string): void;
  err(text: string): void;
  /** Ask a question and return the answer, or null at the end of the input. */
  ask(question: string): Promise<string | null>;
  /** Read a secret without an echo. Returns null if the user stops the input. */
  readSecret(instruction: string): Promise<string | null>;
}

export interface Context {
  cwd: string;
  env: Record<string, string | undefined>;
  home: string;
  /** True if stdin and stdout are a terminal */
  tty: boolean;
  /** Access to the Keychain, the environment and commands for the secrets */
  secrets?: SecretContext;
}

/**
 * Read a secret. From a pipe: all of the input. From a terminal: without an echo, until an empty
 * line, so that a pasted token with a line break stays complete.
 */
async function readSecretInput(instruction: string): Promise<string | null> {
  const stdin = process.stdin;
  if (!stdin.isTTY) return await Bun.stdin.text();
  process.stderr.write(`${instruction}\n> `);
  stdin.setRawMode(true);
  stdin.setEncoding("utf8");
  stdin.resume();
  return new Promise((resolve) => {
    let value = "";
    let line = "";
    const done = (result: string | null) => {
      stdin.off("data", onData);
      stdin.setRawMode(false);
      stdin.pause();
      process.stderr.write("\n");
      resolve(result);
    };
    const onData = (chunk: string) => {
      for (const ch of chunk) {
        if (ch === "\u0003") return done(null); // Ctrl+C
        if (ch === "\u0004") return done(value + line || null); // Ctrl+D
        if (ch === "\r" || ch === "\n") {
          if (line === "" && value !== "") return done(value);
          value += line;
          line = "";
          process.stderr.write("\n> ");
        } else if (ch === "\u007f" || ch === "\b") line = line.slice(0, -1);
        else line += ch;
      }
    };
    stdin.on("data", onData);
  });
}

const processIo: Io = {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
  ask: async (question) => prompt(question),
  readSecret: readSecretInput,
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
  if (first === "token") return tokenCommand(rest, io, ctx);
  if (first === "restore") return restoreCommand(rest, io, ctx);
  if (first === "test") return testCommand(rest, io, ctx);
  if (first === "doctor") return doctorCommand(rest, io, ctx);
  return session(argv, io, ctx);
}

/** sandy test: the security checks in real sandboxes. */
async function testCommand(args: readonly string[], io: Io, ctx: Context): Promise<number> {
  if (args.length > 0) {
    io.err(`sandy test: unexpected argument: ${args[0]}\n`);
    return 2;
  }
  try {
    return await selfTest({
      global: await loadGlobal(sandyPaths(ctx.env, ctx.home)),
      log: (line) => io.err(`${line}\n`),
      out: io.out,
    });
  } catch (error) {
    io.err(`sandy test: ${message(error)}\n`);
    return 1;
  }
}

/** sandy doctor [--clean]: check the setup. */
async function doctorCommand(args: readonly string[], io: Io, ctx: Context): Promise<number> {
  const clean = args[0] === "--clean";
  if (args.length > (clean ? 1 : 0)) {
    io.err(`sandy doctor: unexpected argument: ${args[clean ? 1 : 0]}\n`);
    return 2;
  }
  try {
    return await doctor({
      paths: sandyPaths(ctx.env, ctx.home),
      cwd: ctx.cwd,
      home: ctx.home,
      clean,
      secrets: ctx.secrets ?? processSecretContext(),
      out: io.out,
    });
  } catch (error) {
    io.err(`sandy doctor: ${message(error)}\n`);
    return 1;
  }
}

export interface SessionArgs {
  mode?: Mode;
  allow: string[];
  model?: string;
  effort?: Effort;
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
      model: { type: "string" },
      effort: { type: "string" },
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
    ...(values.model !== undefined ? { model: parseModelFlag(values.model) } : {}),
    ...(values.effort !== undefined ? { effort: parseEffortFlag(values.effort) } : {}),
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
    `# Model:    ${plan.config.model ? modelRef(plan.config.model) : "the default of OpenCode"}`,
    `# Masks:    ${plan.masks.length === 0 ? "none" : plan.masks.length}`,
    ...plan.masks.map((m) => `#   ${m.kind === "dir" ? `${m.rel}/` : m.rel}  (${m.reason})`),
    ...(plan.config.workspace.mode === "rw"
      ? [
          `# Read-only: ${plan.protectedPaths.length === 0 ? "none" : plan.protectedPaths.length}`,
          ...plan.protectedPaths.map((p) => `#   ${p.kind === "dir" ? `${p.rel}/` : p.rel}`),
          `# VM-only:  ${plan.volumes.length === 0 ? "none" : `${plan.volumes.length} (${plan.config.workspace.vmOnlySize} disk volumes)`}`,
          ...plan.volumes.map(
            (v) =>
              `#   ${v.rel}/  (${v.name}${v.createMountPoint ? ", sandy creates the empty folder" : ""})`,
          ),
        ]
      : []),
    `# Network:  allow ${plan.network.allowed.join(", ") || "nothing"}`,
    ...(plan.network.denied.length > 0
      ? [`#           deny ${plan.network.denied.join(", ")}`]
      : []),
    ...(plan.config.network.presets.length > 0
      ? [`#           presets ${plan.config.network.presets.join(", ")}`]
      : []),
    `# Secrets:  ${plan.secretNames.length === 0 ? "none" : ""}`,
    ...plan.secretNames.map((name) => {
      const s = plan.config.secrets[name];
      return `#   ${name} from ${s?.source}, to ${s?.hosts.join(", ")} (${s?.headers.join(", ")})`;
    }),
    `# Instructions: ${plan.instructions.length === 0 ? "none" : "(read-only)"}`,
    ...plan.instructions.map((f) => `#   ${f.entry} -> ${f.target}`),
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
      flags: {
        ...(parsed.mode ? { mode: parsed.mode } : {}),
        allow: parsed.allow,
        ...(parsed.model ? { model: parsed.model } : {}),
        ...(parsed.effort ? { effort: parsed.effort } : {}),
      },
    });
    const scan = await scanSecrets(loaded.project.root, loaded.config);
    for (const warning of scan.warnings) io.err(`sandy: warning: ${warning}\n`);
    const plan = await planSession(loaded, {
      stateDir: paths.state,
      cwd: ctx.cwd,
      command: parsed.command,
      masks: scan.masks,
      protectedPaths: scan.protectedPaths,
      dependencyDirs: scan.dependencyDirs,
      emptyFile: await ensureEmptyFile(paths.share),
    });
    for (const warning of plan.warnings) io.err(`sandy: warning: ${warning}\n`);
    if (parsed.dryRun) {
      await writeRunFiles(plan, ctx.tty);
      io.out(dryRunText(plan, ctx.tty));
      return 0;
    }
    const secrets = await resolveSecrets(
      loaded.config.secrets,
      plan.network.allowed,
      ctx.secrets ?? processSecretContext(),
    );
    for (const warning of secrets.warnings) io.err(`sandy: warning: ${warning}\n`);
    return await runSession(plan, {
      tty: ctx.tty,
      log: (line) => io.err(`${line}\n`),
      secrets,
      scanBefore: scan,
      rescan: () => scanSecrets(loaded.project.root, loaded.config),
    });
  } catch (error) {
    io.err(`sandy: ${message(error)}\n`);
    return 1;
  }
}

/** sandy restore <run-id>: restore the workspace to the state before an rw session. */
async function restoreCommand(args: readonly string[], io: Io, ctx: Context): Promise<number> {
  const [runId, ...extra] = args;
  if (!runId || extra.length > 0 || !/^[A-Za-z0-9._-]+$/.test(runId)) {
    io.err(
      "sandy restore: use `sandy restore <run-id>`. The run ID is in the output of the session.\n",
    );
    return 2;
  }
  try {
    const paths = sandyPaths(ctx.env, ctx.home);
    const record = await readBackupRecord(join(paths.state, "runs", runId));
    const plan = await planRestore(record);
    const { modified, deleted, added } = plan.changes;
    if (modified.length + deleted.length + added.length === 0) {
      io.out(`${record.workspace} has no changes since the start of ${runId}.\n`);
      return 0;
    }
    const lines = [
      `Restore ${record.workspace} to the state before ${runId} (backup ${record.pre.slice(0, 12)}):`,
      ...modified.map((p) => `  restore  ${p}`),
      ...deleted.map((p) => `  restore  ${p}  (deleted since)`),
      ...added.map((p) => `  remove   ${p}  (added since)`),
      "",
      `The current state is saved first (${plan.current.slice(0, 12)} in ${record.gitDir}).`,
      "Files that .gitignore ignores and the dependency folders are not changed.",
      "",
    ];
    io.out(`${lines.join("\n")}\n`);
    const answer = (await io.ask("Restore these files? [y/N] "))?.trim().toLowerCase();
    if (answer !== "y" && answer !== "yes") {
      io.err("Not restored.\n");
      return 1;
    }
    await applyRestore(plan);
    io.out("Restored.\n");
    return 0;
  } catch (error) {
    io.err(`sandy restore: ${message(error)}\n`);
    return 1;
  }
}

/** sandy token set <claude|NAME>: store a secret value in the Keychain. */
async function tokenCommand(args: readonly string[], io: Io, ctx: Context): Promise<number> {
  const [action, target, ...extra] = args;
  if (action !== "set" || !target || extra.length > 0) {
    io.err(`sandy token: use \`sandy token set claude\` or \`sandy token set NAME\`\n`);
    return 2;
  }
  const name = target === "claude" ? "CLAUDE_CODE_OAUTH_TOKEN" : target;
  try {
    const config = await loadGlobal(sandyPaths(ctx.env, ctx.home));
    const spec = config.secrets[name];
    if (!spec) {
      const known = Object.keys(config.secrets).sort().join(", ");
      throw new Error(`no secret ${name} in the config. Known secrets: ${known}`);
    }
    if (!spec.source.startsWith("keychain:")) {
      throw new Error(
        `the source of ${name} is ${spec.source}. sandy token set stores only keychain: sources.`,
      );
    }
    const instruction =
      name === "CLAUDE_CODE_OAUTH_TOKEN"
        ? "Paste the token from `claude setup-token`. Then press Enter on an empty line."
        : `Paste the value of ${name}. Then press Enter on an empty line.`;
    const input = await io.readSecret(instruction);
    if (input === null) {
      io.err("sandy token: stopped. Nothing was stored.\n");
      return 1;
    }
    const value = normalizeToken(name, input);
    const secretCtx = ctx.secrets ?? processSecretContext();
    await storeKeychain(spec.source, value, secretCtx);
    // Read it back: security -i can return 0 also when a command in it failed.
    if ((await readSource(spec.source, secretCtx)) !== value) {
      throw new Error("the stored value is not the same when sandy reads it back");
    }
    io.out(`Stored ${name} (${value.length} characters) in ${spec.source}.\n`);
    return 0;
  } catch (error) {
    io.err(`sandy token: ${message(error)}\n`);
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
