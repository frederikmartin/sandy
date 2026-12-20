// Find the secret files and directories in the workspace. Each one gets a mask in the VM:
// an empty read-only file over a file, an empty read-only tmpfs over a directory.
import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import ignore from "ignore";
import secretPatternsText from "../defaults/secret-patterns" with { type: "text" };
import { ConfigError, readOptional, type SessionConfig } from "./config.ts";

/** More masks than this is an error. It usually means that a large folder must be skipped. */
export const MAX_MASKS = 500;

/**
 * The scan never enters .git. Secrets in the Git history are not masked (a known limit), and
 * .git can hold very many files.
 */
const ALWAYS_SKIP: ReadonlySet<string> = new Set([".git"]);

export interface Mask {
  /** Absolute host path, which is also the guest path */
  path: string;
  /** Path relative to the workspace root, with / */
  rel: string;
  kind: "file" | "dir";
  /** Why the path is masked */
  reason: string;
}

export interface ScanResult {
  masks: Mask[];
  warnings: string[];
}

export class ScanError extends Error {
  override name = "ScanError";
}

export interface Matcher {
  file(rel: string): boolean;
  dir(rel: string): boolean;
}

/** The secret patterns: the configured file or the built-in list, then the project patterns. */
export async function loadSecretPatterns(config: SessionConfig): Promise<string> {
  let base = secretPatternsText;
  if (config.workspace.secretPatterns) {
    const content = await readOptional(config.workspace.secretPatterns);
    if (content === undefined) {
      throw new ConfigError(
        `workspace.secretPatterns: the file ${config.workspace.secretPatterns} does not exist`,
      );
    }
    base = content;
  }
  return [base, ...config.workspace.extraSecretPatterns].join("\n");
}

/** A matcher with gitignore rules. Paths are relative, with /. */
export function createMatcher(patterns: string): Matcher {
  const ig = ignore().add(patterns);
  return {
    file: (rel) => ig.ignores(rel),
    dir: (rel) => ig.ignores(`${rel}/`),
  };
}

type Visit = (rel: string, kind: "file" | "dir" | "symlink") => "skip" | undefined;

/**
 * Walk the workspace without following symbolic links. `visit` returns "skip" for a directory
 * that the walk must not enter.
 */
async function walk(
  root: string,
  skip: ReadonlySet<string>,
  visit: Visit,
  warnings: string[],
): Promise<void> {
  const stack = [""];
  while (stack.length > 0) {
    const dirRel = stack.pop() ?? "";
    let entries: import("node:fs").Dirent[];
    try {
      entries = await readdir(join(root, dirRel), { withFileTypes: true });
    } catch (error) {
      warnings.push(`cannot read ${dirRel || "."}: ${(error as NodeJS.ErrnoException).code}`);
      continue;
    }
    for (const entry of entries) {
      const rel = dirRel ? `${dirRel}/${entry.name}` : entry.name;
      if (entry.isSymbolicLink()) visit(rel, "symlink");
      else if (entry.isDirectory()) {
        if (visit(rel, "dir") === "skip") continue;
        if (ALWAYS_SKIP.has(entry.name) || skip.has(entry.name)) continue;
        stack.push(rel);
      } else if (entry.isFile()) visit(rel, "file");
    }
  }
}

const inside = (rel: string): boolean => rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);

/** Find the paths to mask. */
export async function scanWorkspace(
  root: string,
  matcher: Matcher,
  skipScan: readonly string[],
): Promise<ScanResult> {
  const skip = new Set(skipScan);
  const warnings: string[] = [];
  const masks = new Map<string, Mask>();
  const add = (rel: string, kind: Mask["kind"], reason: string) => {
    if (!masks.has(rel)) masks.set(rel, { path: join(root, rel), rel, kind, reason });
  };
  const symlinks: string[] = [];

  await walk(
    root,
    skip,
    (rel, kind) => {
      if (kind === "symlink") symlinks.push(rel);
      else if (kind === "dir" && matcher.dir(rel)) {
        add(rel, "dir", "pattern");
        return "skip";
      } else if (kind === "file" && matcher.file(rel)) add(rel, "file", "pattern");
      return undefined;
    },
    warnings,
  );

  // A symbolic link to a path in the workspace: if the link name or the target matches,
  // mask the target. Reading through the link then shows the mask.
  for (const rel of symlinks) {
    let target: string;
    try {
      target = await realpath(join(root, rel));
    } catch {
      continue; // dangling link or loop
    }
    const targetRel = relative(root, target);
    if (!inside(targetRel)) continue; // the VM does not see paths outside the workspace
    const info = await stat(target);
    const kind = info.isDirectory() ? "dir" : info.isFile() ? "file" : undefined;
    if (!kind) continue;
    const test = kind === "dir" ? matcher.dir : matcher.file;
    if (test(rel) || test(targetRel)) add(targetRel, kind, `target of the symbolic link ${rel}`);
  }

  // A hard link shows the same content under another name. Mask the other names too.
  const linked = new Map<string, { rel: string; links: number; found: number }>();
  for (const mask of masks.values()) {
    if (mask.kind !== "file") continue;
    const info = await lstat(mask.path);
    if (info.nlink > 1)
      linked.set(`${info.dev}:${info.ino}`, { rel: mask.rel, links: info.nlink, found: 0 });
  }
  if (linked.size > 0) {
    const dirMasks = new Set([...masks.values()].filter((m) => m.kind === "dir").map((m) => m.rel));
    const files: string[] = [];
    await walk(
      root,
      skip,
      (rel, kind) => {
        if (kind === "dir" && dirMasks.has(rel)) return "skip";
        if (kind === "file") files.push(rel);
        return undefined;
      },
      [],
    );
    for (const rel of files) {
      const info = await lstat(join(root, rel));
      const entry = linked.get(`${info.dev}:${info.ino}`);
      if (!entry) continue;
      entry.found += 1;
      if (rel !== entry.rel) add(rel, "file", `hard link of ${entry.rel}`);
    }
    for (const entry of linked.values()) {
      if (entry.found < entry.links) {
        warnings.push(
          `${entry.rel} has ${entry.links} hard links, but only ${entry.found} are in the scanned part of the workspace. If another one is in a skipped folder, the agent can read the secret through it.`,
        );
      }
    }
  }

  // A mask inside a masked directory is not necessary.
  const dirs = [...masks.values()].filter((m) => m.kind === "dir").map((m) => `${m.rel}/`);
  const result = [...masks.values()]
    .filter((m) => !dirs.some((d) => m.rel.startsWith(d)))
    .sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));

  if (result.length > MAX_MASKS) {
    throw new ScanError(
      `${result.length} secret masks, more than ${MAX_MASKS}. Add large folders without secrets to workspace.skipScan, or make the patterns more exact.`,
    );
  }
  return { masks: result, warnings };
}

/** A warning if .git/config has credentials in a remote URL (://user:token@host). */
export async function gitConfigWarning(root: string): Promise<string | undefined> {
  let content: string;
  try {
    content = await readFile(join(root, ".git", "config"), "utf8");
  } catch {
    return undefined; // no .git directory, or a worktree with a .git file
  }
  if (/:\/\/[^\s/@:]+:[^\s/@]+@/.test(content)) {
    return ".git/config has credentials in a remote URL. The agent can read them. Use a credential helper instead.";
  }
  return undefined;
}

/** Scan the workspace of a session: masks and warnings. */
export async function scanSecrets(root: string, config: SessionConfig): Promise<ScanResult> {
  const matcher = createMatcher(await loadSecretPatterns(config));
  const result = await scanWorkspace(root, matcher, config.workspace.skipScan);
  const git = await gitConfigWarning(root);
  return git ? { masks: result.masks, warnings: [...result.warnings, git] } : result;
}
