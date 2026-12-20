// Backup of the workspace before an rw session, in a separate Git directory outside the
// workspace (~/.local/state/sandy/backups/<project-id>.git). sandy never writes into the .git
// directory of the workspace, because the agent can read it.
// The backup follows the .gitignore files of the workspace, so ignored files are not in it.
import { lstat, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";

export class BackupError extends Error {
  override name = "BackupError";
}

export const BACKUP_FILE = "backup.json";

const BackupRecord = z.strictObject({
  runId: z.string(),
  workspace: z.string(),
  gitDir: z.string(),
  /** The commit with the state before the session */
  pre: z.string().regex(/^[a-f0-9]{40,64}$/),
  /** Folders that are not in the backup (dependency folders) */
  excludeDirs: z.array(z.string()),
  createdAt: z.string(),
});
export type BackupRecord = z.infer<typeof BackupRecord>;

export function backupGitDir(stateDir: string, projectId: string): string {
  return join(stateDir, "backups", `${projectId}.git`);
}

/** Git with a fixed identity, no hooks, no signing and no GIT_* variables of the shell. */
async function git(gitDir: string, workTree: string, args: string[]): Promise<string> {
  const env: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(process.env)) if (!k.startsWith("GIT_")) env[k] = v;
  const proc = Bun.spawn(
    [
      "git",
      "-c",
      "user.name=sandy",
      "-c",
      "user.email=sandy@localhost",
      "-c",
      "commit.gpgsign=false",
      "-c",
      "core.hooksPath=/dev/null",
      "-c",
      "core.fsmonitor=false",
      `--git-dir=${gitDir}`,
      `--work-tree=${workTree}`,
      ...args,
    ],
    { cwd: workTree, env, stdin: "ignore", stdout: "pipe", stderr: "pipe" },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0)
    throw new BackupError(`git ${args[0]} failed (exit code ${code}): ${stderr.trim()}`);
  return stdout;
}

const exclusions = (dirs: readonly string[]) => dirs.map((d) => `:(exclude,glob)**/${d}/**`);

/** Commit the current state of the workspace to the backup. Returns the commit hash. */
export async function commitWorkspace(
  gitDir: string,
  workTree: string,
  message: string,
  excludeDirs: readonly string[],
): Promise<string> {
  if (!(await lstat(gitDir).catch(() => undefined))) {
    await mkdir(dirname(gitDir), { recursive: true, mode: 0o700 });
    await git(gitDir, workTree, ["init", "-q"]);
  }
  await git(gitDir, workTree, ["add", "-A", "--", ".", ...exclusions(excludeDirs)]);
  await git(gitDir, workTree, ["commit", "-q", "--allow-empty", "--no-verify", "-m", message]);
  return (await git(gitDir, workTree, ["rev-parse", "HEAD"])).trim();
}

/** Make the backup before a session and write backup.json to the run directory. */
export async function backupWorkspace(options: {
  stateDir: string;
  projectId: string;
  workspace: string;
  runId: string;
  runDir: string;
  excludeDirs: readonly string[];
}): Promise<BackupRecord> {
  const gitDir = backupGitDir(options.stateDir, options.projectId);
  const pre = await commitWorkspace(
    gitDir,
    options.workspace,
    `pre ${options.runId}`,
    options.excludeDirs,
  );
  const record: BackupRecord = {
    runId: options.runId,
    workspace: options.workspace,
    gitDir,
    pre,
    excludeDirs: [...options.excludeDirs],
    createdAt: new Date().toISOString(),
  };
  await writeFile(join(options.runDir, BACKUP_FILE), `${JSON.stringify(record, null, 2)}\n`, {
    mode: 0o600,
  });
  return record;
}

export async function readBackupRecord(runDir: string): Promise<BackupRecord> {
  const path = join(runDir, BACKUP_FILE);
  let content: string;
  try {
    content = await readFile(path, "utf8");
  } catch {
    throw new BackupError(`no backup for this run (${path}). Only rw sessions have a backup.`);
  }
  const result = BackupRecord.safeParse(JSON.parse(content));
  if (!result.success) throw new BackupError(`${path}: unexpected content`);
  return result.data;
}

export interface Changes {
  /** Files that the session changed */
  modified: string[];
  /** Files that the session deleted */
  deleted: string[];
  /** Files that the session added */
  added: string[];
}

/** The changes between two commits of the backup, without rename detection. */
export async function changesBetween(
  record: BackupRecord,
  from: string,
  to: string,
): Promise<Changes> {
  const out = await git(record.gitDir, record.workspace, [
    "diff",
    "--name-status",
    "--no-renames",
    "-z",
    from,
    to,
  ]);
  const parts = out.split("\0").filter(Boolean);
  const changes: Changes = { modified: [], deleted: [], added: [] };
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const status = parts[i];
    const path = parts[i + 1] ?? "";
    if (status === "A") changes.added.push(path);
    else if (status === "D") changes.deleted.push(path);
    else changes.modified.push(path);
  }
  return changes;
}

/** The `git diff --stat` summary between two commits of the backup. */
export async function diffStat(record: BackupRecord, from: string, to: string): Promise<string> {
  return (
    await git(record.gitDir, record.workspace, ["diff", "--stat=100", "--no-renames", from, to])
  ).trimEnd();
}

/** Files that are executable after the session and were not before (new or changed mode). */
export async function newExecutables(
  record: BackupRecord,
  from: string,
  to: string,
): Promise<string[]> {
  const out = await git(record.gitDir, record.workspace, [
    "diff",
    "--raw",
    "--no-renames",
    "-z",
    from,
    to,
  ]);
  const parts = out.split("\0").filter(Boolean);
  const result: string[] = [];
  // Each entry: ":<old mode> <new mode> <old sha> <new sha> <status>" then the path.
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const [oldMode, newMode] = (parts[i] ?? "").slice(1).split(" ");
    if (newMode === "100755" && oldMode !== "100755") result.push(parts[i + 1] ?? "");
  }
  return result;
}

export interface RestorePlan {
  record: BackupRecord;
  /** The commit with the current state, made before the restore (so the restore can be undone) */
  current: string;
  changes: Changes;
}

/** Commit the current state and find what a restore to the state before the session changes. */
export async function planRestore(record: BackupRecord): Promise<RestorePlan> {
  const current = await commitWorkspace(
    record.gitDir,
    record.workspace,
    `before restore of ${record.runId}`,
    record.excludeDirs,
  );
  return { record, current, changes: await changesBetween(record, record.pre, current) };
}

/** Restore the files of the backup: write back changed and deleted files, remove added files. */
export async function applyRestore(plan: RestorePlan): Promise<void> {
  const { record, changes } = plan;
  if (changes.modified.length + changes.deleted.length > 0) {
    await git(record.gitDir, record.workspace, ["checkout", "-f", record.pre, "--", "."]);
  }
  for (const rel of changes.added) await rm(join(record.workspace, rel), { force: true });
}
