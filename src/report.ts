// The session report: what the session changed that matters on the host.
// sandy records the state before the session and compares it after the session.
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  type BackupRecord,
  changesBetween,
  commitWorkspace,
  diffStat,
  newExecutables,
} from "./backup.ts";
import { diffPackages, isDependencyFile, packageScripts, parsePackages } from "./deps.ts";
import { type ScanResult, walk } from "./scan.ts";

/** Files that run code on the host: automatically (.envrc with direnv) or with a common tool. */
const CODE_FILES: ReadonlySet<string> = new Set([
  "Makefile",
  "makefile",
  "GNUmakefile",
  "justfile",
  "Justfile",
  ".justfile",
  "setup.py",
  "build.rs",
  ".envrc",
  "mise.toml",
  ".mise.toml",
  "pyproject.toml",
]);

/**
 * Instructions for agents (by name, at any depth). An agent on the host reads them later, so a
 * prompt injection can put instructions into them. They stay writable: you often want the agent
 * to update them.
 */
const INSTRUCTION_FILES: ReadonlySet<string> = new Set([
  "AGENTS.md",
  "CLAUDE.md",
  "CLAUDE.local.md",
  "GEMINI.md",
  ".cursorrules",
  ".windsurfrules",
  "copilot-instructions.md",
]);

/** Show at most this number of package lines for each file. */
const MAX_PACKAGE_LINES = 40;

export interface FileState {
  hash: string;
  /** The content of a dependency file, for the package diff */
  content?: string;
}

export interface PreState {
  /** Code and dependency files in the workspace (rw mode) */
  files: Map<string, FileState>;
  /** Plan files: relative path -> hash */
  plans: Map<string, string>;
}

const sha = (data: string | Uint8Array) => createHash("sha256").update(data).digest("hex");

function tracked(name: string): boolean {
  return CODE_FILES.has(name) || INSTRUCTION_FILES.has(name) || isDependencyFile(name);
}

/** The code and dependency files of the workspace. The skipped folders are not entered. */
export async function recordFiles(
  root: string,
  skip: readonly string[],
): Promise<Map<string, FileState>> {
  const rels: string[] = [];
  await walk(
    root,
    new Set(skip),
    (rel, kind) => {
      if (kind === "file" && tracked(basename(rel))) rels.push(rel);
      return undefined;
    },
    [],
  );
  const files = new Map<string, FileState>();
  for (const rel of rels) {
    try {
      const content = await readFile(join(root, rel));
      const name = basename(rel);
      files.set(rel, {
        hash: sha(content),
        ...(isDependencyFile(name) ? { content: content.toString("utf8") } : {}),
      });
    } catch {
      // The file is gone or not readable. It does not appear in the report.
    }
  }
  return files;
}

/** The files of a directory and their hashes. A missing directory has no files. */
export async function hashDir(dir: string): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  const walkDir = async (rel: string) => {
    const entries = await readdir(join(dir, rel), { withFileTypes: true }).catch(() => []);
    for (const e of entries) {
      const child = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) await walkDir(child);
      else if (e.isFile()) result.set(child, sha(await readFile(join(dir, child))));
    }
  };
  await walkDir("");
  return result;
}

export interface ReportInput {
  runId: string;
  mode: "ro" | "rw";
  root: string;
  planDir: string;
  /** The skipped folders: workspace.skipScan and the dependency folders */
  skip: readonly string[];
  pre: PreState;
  /** rw mode: the backup record of the session */
  backup?: BackupRecord;
  /** rw mode: the scan before the session */
  scanBefore?: ScanResult;
  /** rw mode: the scan after the session */
  scanAfter?: ScanResult;
}

type Kind = "new" | "changed" | "deleted";

function compareMaps<T>(
  before: Map<string, T>,
  after: Map<string, T>,
  same: (a: T, b: T) => boolean,
) {
  const result: { rel: string; kind: Kind }[] = [];
  for (const [rel, value] of after) {
    const old = before.get(rel);
    if (old === undefined) result.push({ rel, kind: "new" });
    else if (!same(old, value)) result.push({ rel, kind: "changed" });
  }
  for (const rel of before.keys()) if (!after.has(rel)) result.push({ rel, kind: "deleted" });
  return result.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
}

/** Build the report text. Returns undefined if there is nothing to report. */
export async function buildReport(input: ReportInput): Promise<string | undefined> {
  const sections: string[][] = [];

  if (input.mode === "rw") {
    const filesAfter = await recordFiles(input.root, input.skip);
    const fileChanges = compareMaps(input.pre.files, filesAfter, (a, b) => a.hash === b.hash);

    // The workspace changes against the backup.
    if (input.backup) {
      const post = await commitWorkspace(
        input.backup.gitDir,
        input.root,
        `post ${input.runId}`,
        input.backup.excludeDirs,
      );
      const changes = await changesBetween(input.backup, input.backup.pre, post);
      const count = changes.added.length + changes.modified.length + changes.deleted.length;
      sections.push(
        count === 0
          ? ["No changes in the workspace (files that .gitignore ignores are not compared)."]
          : [
              `Changes against the backup ${input.backup.pre.slice(0, 12)}: ${changes.added.length} added, ${changes.modified.length} modified, ${changes.deleted.length} deleted`,
              ...(await diffStat(input.backup, input.backup.pre, post))
                .split("\n")
                .map((l) => `  ${l.trim()}`),
            ],
      );

      // Files that run code on the host.
      const code: string[] = [];
      for (const c of fileChanges) {
        const name = basename(c.rel);
        if (CODE_FILES.has(name)) code.push(`  ! ${c.rel} (${c.kind})`);
        if (name === "package.json") {
          const before = packageScripts(input.pre.files.get(c.rel)?.content ?? "{}");
          const after = packageScripts(filesAfter.get(c.rel)?.content ?? "{}");
          for (const s of diffPackages(before, after)) {
            code.push(`  ! ${c.rel}: script "${s.name}" ${s.kind}: ${s.after ?? s.before}`);
          }
        }
      }
      for (const rel of await newExecutables(input.backup, input.backup.pre, post)) {
        code.push(`  ! ${rel} (new executable file)`);
      }
      const protectedBefore = new Set(input.scanBefore?.protectedPaths.map((p) => p.rel));
      for (const p of input.scanAfter?.protectedPaths ?? []) {
        if (!protectedBefore.has(p.rel)) {
          code.push(
            `  ! ${p.kind === "dir" ? `${p.rel}/` : p.rel} (new: it did not exist at the start, so it was writable)`,
          );
        }
      }
      if (code.length > 0)
        sections.push([
          "Files that run code on the host (review them before you run anything):",
          ...code,
        ]);
    }

    // Instructions for agents on the host.
    const instructions = fileChanges.filter((c) => INSTRUCTION_FILES.has(basename(c.rel)));
    if (instructions.length > 0) {
      sections.push([
        "Agent instruction files (an agent on the host reads them later):",
        ...instructions.map((c) => `  ! ${c.rel} (${c.kind})`),
        "  A prompt injection can put instructions into them. Read the diff before an agent on the host uses them.",
      ]);
    }

    // Dependencies, package by package.
    const deps: string[] = [];
    for (const c of fileChanges) {
      const name = basename(c.rel);
      if (!isDependencyFile(name)) continue;
      const before = parsePackages(name, input.pre.files.get(c.rel)?.content ?? "") ?? new Map();
      const after = parsePackages(name, filesAfter.get(c.rel)?.content ?? "") ?? new Map();
      const changes = diffPackages(
        c.kind === "new" ? new Map() : before,
        c.kind === "deleted" ? new Map() : after,
      );
      if (changes.length === 0 && c.kind === "changed") continue;
      deps.push(`  ${c.rel} (${c.kind})`);
      for (const p of changes.slice(0, MAX_PACKAGE_LINES)) {
        if (p.kind === "added") deps.push(`    + ${p.name} ${p.after}`);
        else if (p.kind === "removed") deps.push(`    - ${p.name} ${p.before}`);
        else deps.push(`    ~ ${p.name} ${p.before} -> ${p.after}`);
      }
      if (changes.length > MAX_PACKAGE_LINES)
        deps.push(`    ... and ${changes.length - MAX_PACKAGE_LINES} more`);
    }
    if (deps.length > 0) {
      sections.push([
        "Dependencies (a new dependency can run code on the host at the next install):",
        ...deps,
      ]);
    }

    // Dependency folders that the session created outside a VM-only volume.
    const depsBefore = new Set(input.scanBefore?.dependencyDirs.map((d) => d.rel));
    const newDirs = (input.scanAfter?.dependencyDirs ?? []).filter((d) => !depsBefore.has(d.rel));
    if (newDirs.length > 0) {
      sections.push([
        "New dependency folders on the host (they were not on a VM-only volume):",
        ...newDirs.map((d) => `  ${d.rel}/`),
        "  The next rw session covers them with a VM-only volume. They contain files for Linux, so delete them if you build on the host.",
      ]);
    }
  }

  // Plan files, in both modes.
  const plans = compareMaps(input.pre.plans, await hashDir(input.planDir), (a, b) => a === b);
  if (plans.length > 0) {
    sections.push([
      `Plan files in ${input.planDir}:`,
      ...plans.map(
        (p) =>
          `  ${p.kind === "new" ? "+" : p.kind === "deleted" ? "-" : "~"} ${p.rel} (${p.kind})`,
      ),
      "  A plan is an instruction for an agent. Read it before you give it to an agent outside the sandbox.",
    ]);
  }

  if (input.mode === "rw") {
    sections.push([
      `Undo this session: sandy restore ${input.runId}`,
      "Review the diff before you build, test or commit on the host.",
    ]);
  }
  if (sections.length === 0) return undefined;
  const header = `sandy report for ${input.runId} (${input.mode})`;
  return `${[header, ...sections.map((s) => s.join("\n"))].join("\n\n")}\n`;
}
