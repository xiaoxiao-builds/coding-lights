export interface ProjectIdentityOptions {
  platform?: NodeJS.Platform;
  nativePlatform?: NodeJS.Platform | string;
  pathKind?: "posix" | "windows";
  realpathSync?: (projectPath: string) => string;
  lstatSync?: typeof import("node:fs").lstatSync;
  readFileSync?: typeof import("node:fs").readFileSync;
  allowDirectory?: (directory: string) => boolean;
}

export interface ProjectIdentity {
  projectId: string;
  projectName: string;
  projectPath: string;
  canonicalPath: string;
  explicitProjectId: boolean;
}

export const PROJECT_ID_DOMAIN: "coding-lights/project-id/v1";
export const PROJECT_ID_HEX_CHARS: 32;
export function canonicalProjectPath(projectPath: string, options?: ProjectIdentityOptions): string;
export function projectIdFromPath(projectPath: string, options?: ProjectIdentityOptions): string;
export function resolveGitWorktreeMainRepo(worktreePath: string, options?: ProjectIdentityOptions): string;
export function resolveProjectIdentity(
  projectPath: string,
  options?: ProjectIdentityOptions,
): ProjectIdentity | null;
