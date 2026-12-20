// One session for each project at a time. The lock file holds the PID of the owner.
// A lock of a process that does not run any more is stale and is replaced.
import { mkdir, open, readFile, rm } from "node:fs/promises";
import { dirname } from "node:path";

export class LockError extends Error {
  override name = "LockError";
}

export interface Lock {
  path: string;
  release(): Promise<void>;
}

export interface LockContent {
  pid: number;
  startedAt: string;
  run: string;
}

/** True if a process with this PID runs (also if it belongs to another user). */
export function processRuns(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

async function readLock(path: string): Promise<LockContent | undefined> {
  try {
    const data = JSON.parse(await readFile(path, "utf8")) as Partial<LockContent>;
    return typeof data.pid === "number" ? (data as LockContent) : undefined;
  } catch {
    return undefined;
  }
}

/** The owner of a lock file, if its process runs. */
export async function liveOwner(path: string): Promise<LockContent | undefined> {
  const owner = await readLock(path);
  return owner && processRuns(owner.pid) ? owner : undefined;
}

/** Create the lock file, or throw a LockError if another live process holds it. */
export async function acquireLock(
  path: string,
  run: string,
  pid: number = process.pid,
): Promise<Lock> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const content: LockContent = { pid, startedAt: new Date().toISOString(), run };
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const file = await open(path, "wx", 0o600);
      await file.writeFile(`${JSON.stringify(content)}\n`);
      await file.close();
      return {
        path,
        release: async () => {
          const current = await readLock(path);
          if (current?.pid === pid) await rm(path, { force: true });
        },
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const owner = await readLock(path);
      if (owner && processRuns(owner.pid)) {
        throw new LockError(
          `another sandy session runs for this project (PID ${owner.pid}, started ${owner.startedAt}, run ${owner.run})`,
        );
      }
      // Stale lock: its process does not run any more.
      await rm(path, { force: true });
    }
  }
  throw new LockError(`cannot create the lock file ${path}`);
}
