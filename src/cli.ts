#!/usr/bin/env bun
// sandy: start OpenCode in a microsandbox microVM.

import { homedir } from "node:os";
import { parseArgs } from "node:util";
import pkg from "../package.json" with { type: "json" };
import { approvalItems, approvalStatus, approve, readApprovals } from "./approvals.ts";
import { buildBase } from "./base.ts";
import { applyProject } from "./config.ts";
import { loadGlobal, loadProjectConfig } from "./load.ts";
import { sandyPaths } from "./paths.ts";
import { resolveProject } from "./project.ts";

const USAGE = `sandy ${pkg.version}

Usage:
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
}

const processIo: Io = {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
  ask: async (question) => prompt(question),
};

const processContext = (): Context => ({ cwd: process.cwd(), env: process.env, home: homedir() });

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
  if (first === undefined || first === "--help" || first === "-h") {
    io.out(USAGE);
    return 0;
  }
  if (first === "build") return build(rest, io, ctx);
  if (first === "approve") return approveCommand(rest, io, ctx);
  io.err(`sandy: unknown argument: ${first}\n\n${USAGE}`);
  return 2;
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
