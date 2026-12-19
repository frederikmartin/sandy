#!/usr/bin/env bun
// sandy: start OpenCode in a microsandbox microVM.

import { parseArgs } from "node:util";
import pkg from "../package.json" with { type: "json" };
import { buildBase } from "./base.ts";
import { sandyPaths } from "./paths.ts";

const USAGE = `sandy ${pkg.version}

Usage:
  sandy build [--force] [--dry-run]   Build the base snapshot
  sandy --version                     Print the version
  sandy --help                        Print this help
`;

export interface Io {
  out(text: string): void;
  err(text: string): void;
}

const processIo: Io = {
  out: (text) => process.stdout.write(text),
  err: (text) => process.stderr.write(text),
};

const message = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

export async function main(argv: readonly string[], io: Io = processIo): Promise<number> {
  const [first, ...rest] = argv;
  if (first === "--version" || first === "-V") {
    io.out(`${pkg.version}\n`);
    return 0;
  }
  if (first === undefined || first === "--help" || first === "-h") {
    io.out(USAGE);
    return 0;
  }
  if (first === "build") return build(rest, io);
  io.err(`sandy: unknown argument: ${first}\n\n${USAGE}`);
  return 2;
}

async function build(args: readonly string[], io: Io): Promise<number> {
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
      stateDir: sandyPaths().state,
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

if (import.meta.main) {
  process.exit(await main(Bun.argv.slice(2)));
}
