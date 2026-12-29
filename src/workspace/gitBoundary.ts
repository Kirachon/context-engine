import fs from 'node:fs';
import path from 'node:path';

/** Capture the caller's grant across asynchronous diff and review work,
 * including a revoke followed by a grant of the same path. */
export function captureGitGrant(client: {
  canAccessWorkspaceGit?: () => boolean;
  captureLookupAccessScope?: () => () => boolean;
}): () => void {
  if (client.canAccessWorkspaceGit?.() === false) throw new Error('Git review requires authorization for the full selected workspace.');
  const current = client.captureLookupAccessScope?.();
  const check = () => {
    if (client.canAccessWorkspaceGit?.() === false || current?.() === false) throw new Error('Workspace scope changed during Git review.');
  };
  check();
  return check;
}

/** Never ask git to discover a repository above the selected workspace.
 * A linked worktree needs a matching backlink; an arbitrary gitfile pointing
 * at someone else's repository is not evidence of workspace ownership.
 */
export function workspaceGitEnv(root: string): NodeJS.ProcessEnv | null {
  try {
    const real = fs.realpathSync.native(root);
    const marker = path.join(real, '.git');
    const entry = fs.lstatSync(marker);
    if (entry.isFile()) {
      if (entry.size > 8192) return null;
      const line = /^gitdir: ([^\r\n]+)\r?\n?$/.exec(fs.readFileSync(marker, 'utf8'));
      if (!line) return null;
      const backlink = path.resolve(real, line[1], 'gitdir');
      const backEntry = fs.lstatSync(backlink);
      if (!backEntry.isFile() || backEntry.size > 8192) return null;
      const target = fs.readFileSync(backlink, 'utf8').trimEnd();
      if (!target || path.relative(marker, path.resolve(path.dirname(backlink), target)) !== '') return null;
    } else if (!entry.isDirectory()) return null;
    const env = { ...process.env };
    // In particular ignore inherited gitdir, common-dir, index, object-store
    // and environment-supplied repo configuration from a hosting git process.
    for (const key of Object.keys(env)) {
      if (/^GIT_(DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|PREFIX|LITERAL_PATHSPECS|GLOB_PATHSPECS|NOGLOB_PATHSPECS|ICASE_PATHSPECS|CONFIG|CONFIG_COUNT|CONFIG_PARAMETERS|CONFIG_KEY_\d+|CONFIG_VALUE_\d+)$/i.test(key)) delete env[key];
    }
    return { ...env, GIT_DIR: marker, GIT_WORK_TREE: real, GIT_OPTIONAL_LOCKS: '0' };
  } catch {
    return null;
  }
}
