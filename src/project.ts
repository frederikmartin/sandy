// The project: its root directory, its ID and the name of its sandbox.
import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import { basename } from "node:path";

export interface Project {
  /** Real path of the Git top level, or of the start directory outside Git */
  root: string;
  /** <name>-<first 8 hex characters of sha256(root)> */
  id: string;
  /** sandy-<id> */
  sandboxName: string;
}

/** The Git top level of `dir`, or undefined if `dir` is not in a Git work tree. */
async function gitTopLevel(dir: string): Promise<string | undefined> {
  try {
    const proc = Bun.spawn(["git", "-C", dir, "rev-parse", "--show-toplevel"], {
      stdout: "pipe",
      stderr: "ignore",
      stdin: "ignore",
    });
    const [out, code] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    const top = out.trim();
    return code === 0 && top !== "" ? top : undefined;
  } catch {
    // git is not installed
    return undefined;
  }
}

/** The project root for a start directory. Symbolic links are resolved. */
export async function findProjectRoot(startDir: string): Promise<string> {
  const top = await gitTopLevel(startDir);
  return realpath(top ?? startDir);
}

/** A short, safe name for sandbox and volume names. */
export function slug(name: string): string {
  const s = name
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/-{2,}/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "")
    .slice(0, 40)
    .replace(/[-.]+$/g, "");
  return s === "" ? "project" : s;
}

export function projectId(root: string): string {
  const hash = createHash("sha256").update(root).digest("hex").slice(0, 8);
  return `${slug(basename(root))}-${hash}`;
}

export async function resolveProject(startDir: string): Promise<Project> {
  const root = await findProjectRoot(startDir);
  const id = projectId(root);
  return { root, id, sandboxName: `sandy-${id}` };
}
