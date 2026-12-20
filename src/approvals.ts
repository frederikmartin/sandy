// Approval by hash for project settings that make the rules less strict.
// A cloned repository must not be able to open the network or get credentials by itself.
import { createHash } from "node:crypto";
import { mkdir, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { ConfigError, type ProjectConfigData, readOptional } from "./config.ts";

export const APPROVALS_FILE = "approvals.json";

/**
 * The settings that make the rules less strict, as sorted text lines.
 * Stricter settings (network.deny, positive extra patterns, extraVmOnlyDirs) are not listed.
 * A negation (!path) in a pattern list removes a mask or a protection, so it is listed.
 */
export function approvalItems(project: ProjectConfigData): string[] {
  const items: string[] = [];
  for (const v of project.network?.allow ?? []) items.push(`network.allow ${v}`);
  for (const v of project.network?.presets ?? []) items.push(`network.presets ${v}`);
  for (const [name, s] of Object.entries(project.secrets ?? {})) {
    items.push(
      `secrets.${name} source=${s.source} hosts=${s.hosts.join(",")} headers=${s.headers.join(",")}`,
    );
  }
  for (const v of project.workspace?.extraSecretPatterns ?? []) {
    if (v.startsWith("!")) items.push(`workspace.extraSecretPatterns ${v}`);
  }
  for (const v of project.workspace?.extraProtectedPaths ?? []) {
    if (v.startsWith("!")) items.push(`workspace.extraProtectedPaths ${v}`);
  }
  return [...new Set(items)].sort();
}

/** SHA-256 of the items. The order of the entries in the file does not change the hash. */
export function approvalHash(items: readonly string[]): string {
  return createHash("sha256").update(items.join("\n")).digest("hex");
}

const ApprovalRecord = z.strictObject({
  root: z.string(),
  hash: z.string().regex(/^[a-f0-9]{64}$/),
  items: z.array(z.string()),
  approvedAt: z.string(),
});
const ApprovalsData = z.strictObject({
  version: z.literal(1),
  projects: z.record(z.string(), ApprovalRecord),
});
export type ApprovalRecord = z.infer<typeof ApprovalRecord>;
export type ApprovalsData = z.infer<typeof ApprovalsData>;

export function approvalsPath(stateDir: string): string {
  return join(stateDir, APPROVALS_FILE);
}

/** Read the approvals. A missing file means no approvals. A damaged file is an error. */
export async function readApprovals(stateDir: string): Promise<ApprovalsData> {
  const path = approvalsPath(stateDir);
  const content = await readOptional(path);
  if (content === undefined) return { version: 1, projects: {} };
  let data: unknown;
  try {
    data = JSON.parse(content);
  } catch {
    throw new ConfigError(`${path}: not valid JSON. Fix or delete the file.`);
  }
  const result = ApprovalsData.safeParse(data);
  if (!result.success)
    throw new ConfigError(`${path}: unexpected content. Fix or delete the file.`);
  return result.data;
}

/** Write the approvals atomically, readable only by the user. */
export async function writeApprovals(stateDir: string, data: ApprovalsData): Promise<void> {
  const path = approvalsPath(stateDir);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, path);
}

export type ApprovalStatus =
  | { state: "not-needed" }
  | { state: "approved"; hash: string }
  | {
      state: "needs-approval";
      hash: string;
      items: string[];
      /** Items that the last approval did not have */
      added: string[];
      /** Items that the last approval had, but the file does not have now */
      removed: string[];
    };

export function approvalStatus(
  approvals: ApprovalsData,
  projectId: string,
  items: readonly string[],
): ApprovalStatus {
  if (items.length === 0) return { state: "not-needed" };
  const hash = approvalHash(items);
  const previous = approvals.projects[projectId];
  if (previous?.hash === hash) return { state: "approved", hash };
  const before = new Set(previous?.items ?? []);
  const now = new Set(items);
  return {
    state: "needs-approval",
    hash,
    items: [...items],
    added: items.filter((i) => !before.has(i)),
    removed: [...before].filter((i) => !now.has(i)).sort(),
  };
}

/** Record the approval of the items for one project. */
export async function approve(
  stateDir: string,
  projectId: string,
  root: string,
  items: readonly string[],
  now: Date = new Date(),
): Promise<string> {
  const approvals = await readApprovals(stateDir);
  const hash = approvalHash(items);
  approvals.projects[projectId] = { root, hash, items: [...items], approvedAt: now.toISOString() };
  await writeApprovals(stateDir, approvals);
  return hash;
}

export class ApprovalRequiredError extends Error {
  override name = "ApprovalRequiredError";
  constructor(
    readonly root: string,
    readonly status: Extract<ApprovalStatus, { state: "needs-approval" }>,
  ) {
    const lines = status.items.map((i) => `  ${i}`).join("\n");
    super(
      `${root}/.sandy.jsonc makes the rules less strict and is not approved:\n${lines}\nRun \`sandy approve\` to review and approve it.`,
    );
  }
}
