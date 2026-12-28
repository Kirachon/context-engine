import * as fs from 'fs';
import * as path from 'path';

export interface WorkspaceResolutionResult {
  workspacePath: string;
  source: 'explicit' | 'cwd';
}

export interface ResolveWorkspaceOptions {
  explicitWorkspace?: string | null;
  cwd?: string;
}

export async function resolveWorkspacePath(options: ResolveWorkspaceOptions = {}): Promise<WorkspaceResolutionResult> {
  const cwd = path.resolve(options.cwd ?? process.cwd());
  const explicit = options.explicitWorkspace?.trim();
  if (!explicit) return { workspacePath: cwd, source: 'cwd' };

  const workspacePath = path.resolve(cwd, explicit);
  if (!fs.existsSync(workspacePath)) {
    throw new Error('[context-engine] Error: Workspace path does not exist: ' + workspacePath);
  }
  if (!fs.statSync(workspacePath).isDirectory()) {
    throw new Error('[context-engine] Error: Workspace path is not a directory: ' + workspacePath);
  }
  return { workspacePath, source: 'explicit' };
}
