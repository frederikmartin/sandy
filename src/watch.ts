// Inode check during a session. When the host replaces a masked or protected path (an editor
// that saves with a rename, `git config`, a new directory), the guest kernel drops its cached
// entry and the mount on it is gone. So sandy records the inodes before the start, compares them
// often, and stops the sandbox at the first change. A short time window stays open.
import { lstat } from "node:fs/promises";
import { dirname } from "node:path";

export interface InodeRecord {
  path: string;
  /** -1 if the path did not exist at the start */
  dev: number;
  ino: number;
}

/** The paths to watch: each path, and each parent directory up to the root (without the root). */
export function watchPaths(root: string, paths: readonly string[]): string[] {
  const result = new Set<string>();
  for (const path of paths) {
    let current = path;
    while (current.startsWith(`${root}/`)) {
      result.add(current);
      current = dirname(current);
    }
  }
  return [...result].sort();
}

async function inode(path: string): Promise<{ dev: number; ino: number }> {
  try {
    const info = await lstat(path);
    return { dev: info.dev, ino: info.ino };
  } catch {
    return { dev: -1, ino: -1 };
  }
}

export async function recordInodes(paths: readonly string[]): Promise<InodeRecord[]> {
  return Promise.all(paths.map(async (path) => ({ path, ...(await inode(path)) })));
}

/** The paths whose inode is not the recorded one any more (replaced, deleted or created). */
export async function changedPaths(records: readonly InodeRecord[]): Promise<string[]> {
  const now = await Promise.all(records.map((r) => inode(r.path)));
  return records
    .filter((r, i) => now[i]?.dev !== r.dev || now[i]?.ino !== r.ino)
    .map((r) => r.path);
}

/**
 * Compare the inodes every `intervalMs`. Call `onChange` once, at the first change.
 * Returns a function that stops the check.
 */
export function watchInodes(
  records: readonly InodeRecord[],
  intervalMs: number,
  onChange: (paths: string[]) => void,
): () => void {
  let stopped = records.length === 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tick = async () => {
    if (stopped) return;
    const changed = await changedPaths(records);
    if (stopped) return;
    if (changed.length > 0) {
      stopped = true;
      onChange(changed);
      return;
    }
    timer = setTimeout(tick, intervalMs);
  };
  if (!stopped) timer = setTimeout(tick, intervalMs);
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
  };
}
