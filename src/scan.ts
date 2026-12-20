// Scan the workspace. Every mode: find the secret files and directories; each one gets a mask in
// the VM (an empty read-only file over a file, an empty read-only tmpfs over a directory).
// rw mode: also find the protected paths (a read-only mount over each one) and the dependency
// folders (a VM-only disk volume over each one).
import { lstat, readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, join, relative } from "node:path";
import ignore from "ignore";
import protectedPathsText from "../defaults/protected-paths" with { type: "text" };
import secretPatternsText from "../defaults/secret-patterns" with { type: "text" };
import { ConfigError, readOptional, type SessionConfig } from "./config.ts";

/** More masks than this is an error. It usually means that a large folder must be skipped. */
export const MAX_MASKS = 500;

/**
 * The scan never enters .git. Secrets in the Git history are not masked (a known limit), and
 * .git can hold very many files.
 */
const ALWAYS_SKIP: ReadonlySet<string> = new Set([".git"]);

/** A manifest in the workspace root means that its dependency folder will exist. */
const ROOT_MANIFESTS: readonly (readonly [string, string])[] = [
  ["package.json", "node_modules"],
  ["pyproject.toml", ".venv"],
  ["requirements.txt", ".venv"],
  ["Cargo.toml", "target"],
];

export interface Mask {
  /** Absolute host path, which is also the guest path */
  path: string;
  /** Path relative to the workspace root, with / */
  rel: string;
  kind: "file" | "dir";
  /** Why the path is masked */
  reason: string;
}

export interface ProtectedPath {
  path: string;
  rel: string;
  kind: "file" | "dir";
}

export interface DependencyDir {
  path: string;
  rel: string;
  /** False if sandy must create the folder on the host as the mount point */
  exists: boolean;
}

export interface ScanResult {
  masks: Mask[];
  /** rw mode only */
  protectedPaths: ProtectedPath[];
  /** rw mode only */
  dependencyDirs: DependencyDir[];
  warnings: string[];
}

export class ScanError extends Error {
  override name = "ScanError";
}

export interface Matcher {
  file(rel: string): boolean;
  dir(rel: string): boolean;
}

/** A pattern list: the configured file or the built-in list, then the project patterns. */
async function loadPatterns(
  key: string,
  configured: string | undefined,
  builtin: string,
  extra: readonly string[],
): Promise<string> {
  let base = builtin;
  if (configured) {
    const content = await readOptional(configured);
    if (content === undefined)
      throw new ConfigError(`${key}: the file ${configured} does not exist`);
    base = content;
  }
  return [base, ...extra].join("\n");
}

export function loadSecretPatterns(config: SessionConfig): Promise<string> {
  const ws = config.workspace;
  return loadPatterns(
    "workspace.secretPatterns",
    ws.secretPatterns,
    secretPatternsText,
    ws.extraSecretPatterns,
  );
}

export function loadProtectedPaths(config: SessionConfig): Promise<string> {
  const ws = config.workspace;
  return loadPatterns(
    "workspace.protectedPaths",
    ws.protectedPaths,
    protectedPathsText,
    ws.extraProtectedPaths,
  );
}

/** A matcher with gitignore rules. Paths are relative, with /. */
export function createMatcher(patterns: string): Matcher {
  const ig = ignore().add(patterns);
  return {
    file: (rel) => ig.ignores(rel),
    dir: (rel) => ig.ignores(`${rel}/`),
  };
}

export type Visit = (rel: string, kind: "file" | "dir" | "symlink") => "skip" | undefined;

/**
 * Walk the workspace without following symbolic links. `visit` returns "skip" for a directory
 * that the walk must not enter.
 */
export async function walk(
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
const under = (rel: string, dirs: Iterable<string>): boolean => {
  for (const d of dirs) if (rel.startsWith(`${d}/`)) return true;
  return false;
};
const byRel = <T extends { rel: string }>(a: T, b: T) =>
  a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0;

export interface ScanOptions {
  secrets: Matcher;
  skipScan: readonly string[];
  /** rw mode: the protected paths */
  protect?: Matcher;
  /** rw mode: the names of the dependency folders */
  vmOnlyDirs?: readonly string[];
}

/** Find the paths to mask, and in rw mode the paths to protect and the dependency folders. */
export async function scanWorkspace(root: string, options: ScanOptions): Promise<ScanResult> {
  const { secrets, protect } = options;
  const skip = new Set(options.skipScan);
  const vmOnly = new Set(options.vmOnlyDirs ?? []);
  const warnings: string[] = [];
  const masks = new Map<string, Mask>();
  const addMask = (rel: string, kind: Mask["kind"], reason: string) => {
    if (!masks.has(rel)) masks.set(rel, { path: join(root, rel), rel, kind, reason });
  };
  const protectedPaths = new Map<string, ProtectedPath>();
  const protectedDirs = new Set<string>();
  const dependencyDirs = new Map<string, DependencyDir>();
  const symlinks: string[] = [];

  await walk(
    root,
    skip,
    (rel, kind) => {
      if (kind === "symlink") {
        symlinks.push(rel);
        return undefined;
      }
      if (kind === "dir") {
        if (secrets.dir(rel)) {
          addMask(rel, "dir", "pattern");
          return "skip";
        }
        if (vmOnly.has(basename(rel))) {
          dependencyDirs.set(rel, { path: join(root, rel), rel, exists: true });
          return "skip";
        }
        if (protect && !under(rel, protectedDirs) && protect.dir(rel)) {
          protectedPaths.set(rel, { path: join(root, rel), rel, kind: "dir" });
          protectedDirs.add(rel);
        }
        // The walk also enters a protected directory: it can contain secrets.
        return undefined;
      }
      if (secrets.file(rel)) addMask(rel, "file", "pattern");
      else if (protect && !under(rel, protectedDirs) && protect.file(rel)) {
        protectedPaths.set(rel, { path: join(root, rel), rel, kind: "file" });
      }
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
    const test = kind === "dir" ? secrets.dir : secrets.file;
    if (test(rel) || test(targetRel))
      addMask(targetRel, kind, `target of the symbolic link ${rel}`);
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
      if (rel !== entry.rel) addMask(rel, "file", `hard link of ${entry.rel}`);
    }
    for (const entry of linked.values()) {
      if (entry.found < entry.links) {
        warnings.push(
          `${entry.rel} has ${entry.links} hard links, but only ${entry.found} are in the scanned part of the workspace. If another one is in a skipped folder, the agent can read the secret through it.`,
        );
      }
    }
  }

  // A manifest in the root adds its dependency folder, also before the first install.
  for (const [manifest, dir] of ROOT_MANIFESTS) {
    if (!vmOnly.has(dir) || dependencyDirs.has(dir)) continue;
    const info = await lstat(join(root, manifest)).catch(() => undefined);
    if (!info?.isFile()) continue;
    const existing = await lstat(join(root, dir)).catch(() => undefined);
    if (existing && !existing.isDirectory()) {
      warnings.push(`${dir} is not a directory, so it cannot get a dependency volume`);
      continue;
    }
    dependencyDirs.set(dir, { path: join(root, dir), rel: dir, exists: existing !== undefined });
  }

  // A mask inside a masked directory or inside a dependency folder is not necessary: the
  // directory mask or the empty volume hides the path already.
  const covers = [
    ...[...masks.values()].filter((m) => m.kind === "dir").map((m) => m.rel),
    ...dependencyDirs.keys(),
  ];
  const maskList = [...masks.values()].filter((m) => !under(m.rel, covers)).sort(byRel);

  if (maskList.length > MAX_MASKS) {
    throw new ScanError(
      `${maskList.length} secret masks, more than ${MAX_MASKS}. Add large folders without secrets to workspace.skipScan, or make the patterns more exact.`,
    );
  }
  return {
    masks: maskList,
    protectedPaths: [...protectedPaths.values()].sort(byRel),
    dependencyDirs: [...dependencyDirs.values()].sort(byRel),
    warnings,
  };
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

/** Scan the workspace of a session. */
export async function scanSecrets(root: string, config: SessionConfig): Promise<ScanResult> {
  const rw = config.workspace.mode === "rw";
  const result = await scanWorkspace(root, {
    secrets: createMatcher(await loadSecretPatterns(config)),
    skipScan: config.workspace.skipScan,
    ...(rw
      ? {
          protect: createMatcher(await loadProtectedPaths(config)),
          vmOnlyDirs: config.workspace.vmOnlyDirs,
        }
      : {}),
  });
  const git = await gitConfigWarning(root);
  return git ? { ...result, warnings: [...result.warnings, git] } : result;
}
