// Load the config for one session: defaults -> global -> approved project config -> flags.
import { join } from "node:path";
import {
  ApprovalRequiredError,
  type ApprovalStatus,
  approvalItems,
  approvalStatus,
  readApprovals,
} from "./approvals.ts";
import {
  applyProject,
  type FullConfigData,
  GLOBAL_CONFIG_FILE,
  mergeGlobal,
  PROJECT_CONFIG_FILE,
  type ProjectConfigData,
  parseDefaults,
  parseGlobalConfig,
  parseProjectConfig,
  readOptional,
  type SessionConfig,
  type SessionFlags,
  toSessionConfig,
} from "./config.ts";
import type { SandyPaths } from "./paths.ts";
import { type Project, resolveProject } from "./project.ts";

export interface ProjectConfigFile {
  /** Path of .sandy.jsonc, or undefined if the project has none */
  path?: string;
  data: ProjectConfigData;
}

/** The defaults with the global config applied. A missing global config is not an error. */
export async function loadGlobal(paths: SandyPaths): Promise<FullConfigData> {
  const path = join(paths.config, GLOBAL_CONFIG_FILE);
  const content = await readOptional(path);
  const defaults = parseDefaults();
  return content === undefined ? defaults : mergeGlobal(defaults, parseGlobalConfig(path, content));
}

export async function loadProjectConfig(root: string): Promise<ProjectConfigFile> {
  const path = join(root, PROJECT_CONFIG_FILE);
  const content = await readOptional(path);
  return content === undefined ? { data: {} } : { path, data: parseProjectConfig(path, content) };
}

export interface LoadedSession {
  project: Project;
  config: SessionConfig;
  projectConfig: ProjectConfigFile;
  approval: ApprovalStatus;
}

export interface LoadOptions {
  cwd: string;
  paths: SandyPaths;
  home: string;
  flags?: SessionFlags;
}

/**
 * Load everything for a session. Throws ApprovalRequiredError if the project config makes the
 * rules less strict and its current content is not approved.
 */
export async function loadSession(options: LoadOptions): Promise<LoadedSession> {
  const project = await resolveProject(options.cwd);
  const global = await loadGlobal(options.paths);
  const projectConfig = await loadProjectConfig(project.root);
  const approval = approvalStatus(
    await readApprovals(options.paths.state),
    project.id,
    approvalItems(projectConfig.data),
  );
  if (approval.state === "needs-approval") throw new ApprovalRequiredError(project.root, approval);
  const merged = applyProject(global, projectConfig.data);
  const config = toSessionConfig(merged, projectConfig.data, options.flags ?? {}, options.home);
  return { project, config, projectConfig, approval };
}
