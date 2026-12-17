#!/usr/bin/env bun
// sandy: start OpenCode in a microsandbox microVM. See PLAN.md.
// This file is the entry point. Phase 2 adds the commands.

import pkg from "../package.json" with { type: "json" };

const USAGE = `sandy ${pkg.version}

Usage:
  sandy --version   Print the version
  sandy --help      Print this help
`;

export function main(argv: readonly string[]): { code: number; out: string } {
  const [first] = argv;
  if (first === "--version" || first === "-V") return { code: 0, out: `${pkg.version}\n` };
  if (first === undefined || first === "--help" || first === "-h") return { code: 0, out: USAGE };
  return { code: 2, out: `sandy: unknown argument: ${first}\n\n${USAGE}` };
}

if (import.meta.main) {
  const { code, out } = main(Bun.argv.slice(2));
  (code === 0 ? process.stdout : process.stderr).write(out);
  process.exit(code);
}
