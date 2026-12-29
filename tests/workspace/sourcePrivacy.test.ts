import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { legacyCheckpointScope } from '../../src/mcp/services/legacyPlanCheckpoint.js';
import { handleReviewGitDiff } from '../../src/mcp/tools/gitReview.js';
import { internalContextBundle } from '../../src/internal/handlers/context.js';
import { FEATURE_FLAGS } from '../../src/config/features.js';
import { ContextServiceClient } from '../../src/mcp/serviceClient.js';
import { RootsManager } from '../../src/mcp/roots/rootsManager.js';
import { getGitStatus, getStagedDiff } from '../../src/mcp/utils/gitUtils.js';
import { createGitMetadataConnector } from '../../src/internal/connectors/gitMetadata.js';
import { compileIgnoreRules } from '../../src/internal/discovery/ignoreCompiler.js';
import { evaluateContextResourcePolicy } from '../../src/security/contextPolicy.js';
import { handleGetFile } from '../../src/mcp/tools/file.js';

let root: string;
const previous = process.env.CE_PROTECTED_PATHS;
const write = (name: string, content = 'fictional fixture') => {
  const abs = path.join(root, name);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content);
};
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-source-privacy-'));
  delete process.env.CE_PROTECTED_PATHS;
});
afterEach(() => {
  if (previous === undefined) delete process.env.CE_PROTECTED_PATHS;
  else process.env.CE_PROTECTED_PATHS = previous;
  fs.rmSync(root, { recursive: true, force: true });
});

it('separates root-private and custom read denials from ordinary discovery exclusions', async () => {
  write('.gitignore', 'private/\ndist/\n');
  write('.contextignore', '!private/\n!records/\n');
  write('private/hidden.js'); write('dist/build.js', 'fictional compiled output');
  write('records/report.csv'); write('records2/report.csv'); write('src/normal.ts');
  process.env.CE_PROTECTED_PATHS = '["records"]';
  const client = new ContextServiceClient(root);
  for (const name of ['private/hidden.js', 'records/report.csv']) {
    await expect(handleGetFile({ path: name }, client)).rejects.toThrow(/protected/i);
    expect(evaluateContextResourcePolicy({ workspaceRoot: root, requestedPath: name }).allowed).toBe(false);
    expect(compileIgnoreRules({ workspacePath: root }).matchesIgnoreRule(name, 'file')).toBe(true);
  }
  for (const name of ['dist/build.js', 'records2/report.csv', 'src/normal.ts']) {
    await expect(handleGetFile({ path: name }, client)).resolves.toContain('fictional');
  }
});

it('denies credential defaults and refuses malformed policy instead of ignoring it', async () => {
  const client = new ContextServiceClient(root);
  for (const name of ['app/.env.production', 'keys/id_ed25519', 'fixtures/credentials.yml', '.git/HEAD']) {
    write(name);
    await expect(client.getFile(name)).rejects.toThrow(/protected/i);
  }
  for (const name of ['.augment-search-cache.json', '.augment-context-cache.json', '.augment-dense-index.json', '.augment-plans/example.plan.json']) {
    write(name);
    await expect(client.getFile(name)).rejects.toThrow(/protected|Private plan/);
    expect(evaluateContextResourcePolicy({ workspaceRoot: root, requestedPath: name }).allowed).toBe(false);
    expect(compileIgnoreRules({ workspacePath: root }).matchesIgnoreRule(name, 'file')).toBe(true);
  }
  write('README.md');
  for (const value of ['null', '{', '["../other"]', '["/absolute"]', '["*.csv"]', '["D:/"]']) {
    process.env.CE_PROTECTED_PATHS = value;
    await expect(client.getFile('README.md')).rejects.toThrow(/Invalid CE_PROTECTED_PATHS/);
  }
});

it('applies policy and client roots to the canonical target of in-workspace directory aliases', async () => {
  write('private/note.txt'); write('open/note.txt'); write('allowed/here.txt');
  fs.symlinkSync(path.join(root, 'private'), path.join(root,'allowed','alias'), 'junction');
  fs.symlinkSync(path.join(root, 'open'), path.join(root,'allowed','open-alias'), 'junction');
  const client = new ContextServiceClient(root);
  await expect(client.getFile('allowed/alias/note.txt')).rejects.toThrow(/protected/);
  expect(evaluateContextResourcePolicy({ workspaceRoot: root, requestedPath: 'allowed/alias/note.txt' }).allowed).toBe(false);
  await expect(client.getFile('allowed/open-alias/note.txt')).resolves.toBe('fictional fixture');
  const roots = new RootsManager(root);
  roots.configureFromClientCapabilities({roots:{}});
  roots.updateRoots([{uri:pathToFileURL(path.join(root,'allowed')).href}]);
  client.setRootsManager(roots);
  expect(client.canAccessWorkspaceGit()).toBe(false);
  await expect(client.getFile('allowed/open-alias/note.txt')).rejects.toThrow(/outside client-provided roots/);
  await expect(client.getFile('allowed/here.txt')).resolves.toBe('fictional fixture');
  await expect(client.getFile('../elsewhere.txt')).rejects.toThrow(/traversal/);
});

it('exposes only selected-repository metadata and excludes protected changes from Git status and diffs', async () => {
  execFileSync('git', ['init','--quiet'], { cwd: root });
  write('normal.ts', 'fictional public change');
  write('private/report.csv', 'fictional protected change');
  write('custom/note.md', 'fictional custom change');
  write('nested/hello.ts', 'nested change');
  // Stage only these newly created fixture files.
  execFileSync('git', ['add','--','normal.ts','private','custom','nested'], {cwd:root});
  process.env.CE_PROTECTED_PATHS = '["custom"]';
  const nested = path.join(root, 'nested');
  expect(await createGitMetadataConnector().collect(nested)).toBeNull();
  await expect(getStagedDiff(nested)).rejects.toThrow(/No authorized Git/);
  const status = await getGitStatus(root);
  expect(status.is_git_repo).toBe(true);
  expect(status.file_counts?.total).toBe(2);
  const diff = await getStagedDiff(root);
  expect(diff.files_changed.sort()).toEqual(['nested/hello.ts','normal.ts']);
  expect(diff.diff).not.toContain('fictional protected');
  expect(diff.diff).not.toContain('fictional custom');
  const signal = await createGitMetadataConnector().collect(root);
  expect(signal?.details.join(' ')).toContain('total_changed_files=2');
});

it('drops a Git review whose caller grant was replaced while the review was running', async () => {
  execFileSync('git',['init','--quiet'],{cwd:root});
  write('public.ts','export const introductory = 1;');
  execFileSync('git',['add','public.ts'],{cwd:root});
  let generation = 1;
  const client = {
    getWorkspacePath: () => root,
    canAccessWorkspaceGit: () => true,
    captureLookupAccessScope: () => { const g = generation; return () => g === generation; },
    searchAndAsk: async () => {
      await Promise.resolve(); generation++;
      return JSON.stringify({ findings:[], overall_correctness:'patch is correct',overall_explanation:'fictional',overall_confidence_score:1 });
    },
  };
  await expect(handleReviewGitDiff({},client as unknown as ContextServiceClient)).rejects.toThrow(/scope changed/);
});

it('rechecks an earlier local index, cache and graph after a stricter launch profile', async () => {
  const names = ['CONTEXT_ENGINE_OFFLINE_ONLY','CE_RETRIEVAL_PROVIDER'] as const;
  const saved = names.map(k=>process.env[k]);
  const oldFlag = FEATURE_FLAGS.index_state_store;
  try {
    FEATURE_FLAGS.index_state_store = true;
    process.env.CONTEXT_ENGINE_OFFLINE_ONLY='1'; process.env.CE_RETRIEVAL_PROVIDER='local_native';
    write('notes/term.ts','export function fictionalLarchInvoice() { return 777; }');
    write('general.ts','export const ordinaryFixture = 42;');
    const old = new ContextServiceClient(root);
    await old.indexWorkspace();
    expect(old.getIndexStatus().isStale).toBe(false);
    expect((await old.getGraphNavigationSnapshot()).payload?.files.map(f=>f.path) ?? []).toContain('notes/term.ts');
    expect(JSON.stringify(await internalContextBundle('fictionalLarchInvoice',old,{includeMemories:false}))).toContain('notes/term.ts');
    process.env.CE_PROTECTED_PATHS='["notes"]';
    for (const client of [old,new ContextServiceClient(root)]) {
      client.getIndexStatus();
      const hits = await client.localKeywordSearch('fictionalLarchInvoice',5);
      expect(hits.map(h=>h.path)).not.toContain('notes/term.ts');
      const pack = await internalContextBundle('fictionalLarchInvoice',client,{includeMemories:false});
      expect(JSON.stringify(pack)).not.toMatch(/notes[\\/]term\.ts|return 777/);
      expect((await client.getGraphNavigationSnapshot()).payload?.files.map(f=>f.path) ?? []).not.toContain('notes/term.ts');
    }
    write('.context-engine/context-packs/fixture.json');
    await expect(old.getFile('.context-engine/context-packs/fixture.json')).rejects.toThrow(/protected/);
  } finally {
    FEATURE_FLAGS.index_state_store = oldFlag;
    names.forEach((k,i)=>{ if(saved[i]===undefined) delete process.env[k]; else process.env[k]=saved[i]; });
  }
});

it('preserves the old index when a discovered directory becomes an alias or the protected profile changes mid-read', async () => {
  const oldStore = FEATURE_FLAGS.index_state_store;
  FEATURE_FLAGS.index_state_store = true;
  try {
    write('dir/read.ts','export const originalRegular = 1;');
    write('other/read.ts','export const independentRegular = 2;');
    const client = new ContextServiceClient(root);
    expect((await client.indexWorkspace()).errors).toEqual([]);
    const file = path.join(root,'.context-engine-index-state.json');
    const old = fs.readFileSync(file,'utf8');
    const subject = client as any;
    const read = subject.readFileContentsAsync.bind(client);
    const spy = jest.spyOn(subject,'readFileContentsAsync');
    spy.mockImplementationOnce(async (...args: unknown[]) => {
      fs.renameSync(path.join(root,'dir'),path.join(root,'parked'));
      fs.symlinkSync(path.join(root,'other'),path.join(root,'dir'),'junction');
      return read(...args);
    });
    expect((await client.indexWorkspace({force:true})).errors).not.toHaveLength(0);
    expect(fs.readFileSync(file,'utf8')).toBe(old);
    fs.unlinkSync(path.join(root,'dir'));
    fs.renameSync(path.join(root,'parked'),path.join(root,'dir'));
    spy.mockImplementationOnce(async (...args: unknown[]) => {
      const result = await read(...args);
      process.env.CE_PROTECTED_PATHS = '["dir"]';
      return result;
    });
    expect((await client.indexWorkspace({force:true})).errors.join(' ')).toMatch(/protected/i);
    expect(fs.readFileSync(file,'utf8')).toBe(old);
  } finally {
    FEATURE_FLAGS.index_state_store = oldStore;
  }
});

it('reads real linked worktrees but not standalone pointers to another repository', async () => {
  const repo = path.join(root,'repo'), linked = path.join(root,'linked'), plain = path.join(root,'plain');
  fs.mkdirSync(repo); fs.mkdirSync(plain);
  execFileSync('git',['init','--quiet'],{cwd:repo});
  execFileSync('git',['-c','user.name=Fixture','-c','user.email=fixture@example.invalid','-c','commit.gpgsign=false','commit','--allow-empty','-qm','fixture'],{cwd:repo});
  execFileSync('git',['worktree','add','--quiet','-b','linked-fixture',linked],{cwd:repo});
  expect((await getGitStatus(linked)).current_branch).toBe('linked-fixture');
  const oldScope = (workspace:string, head:string|null) => {
    const real = fs.realpathSync.native(workspace);
    return createHash('sha256').update(JSON.stringify([process.platform === 'win32' ? real.toLowerCase() : real,head])).digest('hex');
  };
  const branch = execFileSync('git',['symbolic-ref','HEAD'], {cwd:repo,encoding:'utf8'}).trim();
  expect(legacyCheckpointScope(repo)).toBe(oldScope(repo,'ref: ' + branch));
  expect(legacyCheckpointScope(linked)).toBe(oldScope(linked,'ref: refs/heads/linked-fixture'));
  const inside = path.join(repo,'inside');
  fs.mkdirSync(inside);
  expect(legacyCheckpointScope(inside)).toBe(oldScope(inside,null));
  expect(legacyCheckpointScope(inside)).not.toBe(oldScope(inside,'ref: ' + branch));
  write('plain/.git', 'gitdir: ' + path.join(repo,'.git') + '\n');
  expect((await getGitStatus(plain)).is_git_repo).toBe(false);
});
