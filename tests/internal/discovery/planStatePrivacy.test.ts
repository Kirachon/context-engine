import { expect, it } from '@jest/globals';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { checkPathEligibility, produceDiscoveryManifest } from '../../../src/internal/discovery/discoveryManifest.js';
import { compileIgnoreRules } from '../../../src/internal/discovery/ignoreCompiler.js';
import { evaluateContextResourcePolicy } from '../../../src/security/contextPolicy.js';
import { ContextServiceClient } from '../../../src/mcp/serviceClient.js';

it('never treats private plan stores or migration archives as source even with an explicit negation', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ce-bookmark-private-'));
  try {
    await fs.writeFile(path.join(root, 'app.ts'), 'export const visible = true;\n');
    await fs.writeFile(path.join(root, '.contextignore'), '!.context-engine-plans/**\n!.augment-plans/**\n');
    const before=await produceDiscoveryManifest({workspacePath:root,readMode:'strict'});
    const rules=compileIgnoreRules({workspacePath:root});
    const client=new ContextServiceClient(root);
    for (const hidden of ['.context-engine-plans','.augment-plans']) {
      await fs.mkdir(path.join(root,hidden,'.legacy-checkpoints'),{recursive:true});
      for (const relative of [hidden+'/plans-index.json',hidden+'/.legacy-checkpoints/fictional.json']) {
        await fs.writeFile(path.join(root,relative),JSON.stringify({notes:'FICTIONAL_PRIVATE_RECEIPT'}));
        expect((await checkPathEligibility(root,relative,rules)).eligible).toBe(false);
        await expect(client.getFile(relative)).rejects.toThrow(/private plan storage/i);
        for (const mode of ['strict','balanced','permissive'] as const) {
          const policy=evaluateContextResourcePolicy({workspaceRoot:root,requestedPath:relative,mode});
          expect(policy.action).toBe('block');expect(policy.receipts[0].reason).toBe('private_plan_store');
        }
      }
    }
    const after=await produceDiscoveryManifest({workspacePath:root,readMode:'strict'});
    expect(after.files.map(file=>file.path)).toContain('app.ts');
    expect(after.files).toEqual(before.files);expect(after.generation_fingerprint).toBe(before.generation_fingerprint);
  } finally {await fs.rm(root,{recursive:true,force:true});}
});
