import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { resolveWorkspacePath } from '../../src/workspace/resolveWorkspace.js';

describe('resolveWorkspacePath', () => {
  it('prefers explicit workspace over inferred paths', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-workspace-explicit-'));
    const repoRoot = path.join(tempDir, 'repo');
    const nested = path.join(repoRoot, 'nested', 'child');
    const explicit = path.join(tempDir, 'manual-workspace');
    fs.mkdirSync(path.join(repoRoot, '.git'), { recursive: true });
    fs.mkdirSync(nested, { recursive: true });
    fs.mkdirSync(explicit, { recursive: true });

    try {
      const result = await resolveWorkspacePath({
        explicitWorkspace: explicit,
        cwd: nested,
      });

      expect(result.workspacePath).toBe(path.resolve(explicit));
      expect(result.source).toBe('explicit');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('resolves relative explicit workspace paths', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-workspace-relative-'));
    const explicit = path.join(tempDir, 'manual-workspace');
    fs.mkdirSync(explicit, { recursive: true });

    try {
      const result = await resolveWorkspacePath({
        explicitWorkspace: path.relative(tempDir, explicit),
        cwd: tempDir,
      });

      expect(result.workspacePath).toBe(path.resolve(explicit));
      expect(result.source).toBe('explicit');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('throws when an explicit workspace path does not exist', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-workspace-missing-'));

    try {
      await expect(
        resolveWorkspacePath({
          explicitWorkspace: path.join(tempDir, 'missing-workspace'),
          cwd: tempDir,
        })
      ).rejects.toThrow(/Workspace path does not exist/i);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('throws when an explicit workspace path is not a directory', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-workspace-file-'));
    const explicit = path.join(tempDir, 'workspace-file.txt');
    fs.writeFileSync(explicit, 'not a directory', 'utf-8');

    try {
      await expect(
        resolveWorkspacePath({
          explicitWorkspace: explicit,
          cwd: tempDir,
        })
      ).rejects.toThrow(/Workspace path is not a directory/i);
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('keeps cwd when launched from the repo root', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-workspace-root-'));
    fs.mkdirSync(path.join(tempDir, '.git'), { recursive: true });

    try {
      const result = await resolveWorkspacePath({ cwd: tempDir });

      expect(result.workspacePath).toBe(path.resolve(tempDir));
      expect(result.source).toBe('cwd');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('keeps an explicitly selected nested directory narrow by default', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-workspace-git-root-'));
    const repoRoot = path.join(tempDir, 'repo');
    const nested = path.join(repoRoot, 'apps', 'api');
    fs.mkdirSync(path.join(repoRoot, '.git'), { recursive: true });
    fs.mkdirSync(nested, { recursive: true });

    try {
      const result = await resolveWorkspacePath({ cwd: nested });

      expect(result.workspacePath).toBe(path.resolve(nested));
      expect(result.source).toBe('cwd');
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it('does not inspect ancestor metadata to resolve an implicit workspace', async () => {
    const stat = jest.spyOn(fs.promises, 'stat');
    try {
      const result = await resolveWorkspacePath({ cwd: os.tmpdir() });
      expect(result).toEqual({ workspacePath: path.resolve(os.tmpdir()), source: 'cwd' });
      expect(stat).not.toHaveBeenCalled();
    } finally { stat.mockRestore(); }
  });
});
