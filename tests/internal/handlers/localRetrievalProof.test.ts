import { describe, expect, it, jest } from '@jest/globals';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { localRetrievalStatus } from '../../../src/internal/handlers/localRetrievalProof.js';
import type { ContextServiceClient, IndexStatus } from '../../../src/mcp/serviceClient.js';

function fixture() {
  let epoch = 0, generation: string | null = 'ready', deny = false;
  const status = { isStale: false } as IndexStatus;
  const c = {
    getActiveRetrievalProviderId: () => 'local_native',
    captureLookupAccessScope: () => {
      const before = epoch;
      return () => !deny && before === epoch;
    },
    getHandlerMemoGeneration: () => generation,
    getIndexStatus: jest.fn(() => status),
  };
  return { client: c as unknown as ContextServiceClient, scan: c.getIndexStatus,
    invalidate: () => ++epoch, deny: () => deny = true, cold: () => generation = null };
}
function request(client: ContextServiceClient): Promise<() => IndexStatus> {
  const queued = localRetrievalStatus(client);
  if (!queued || !('pending' in queued)) throw new Error('Expected a batched proof');
  return queued.pending;
}

describe('local retrieval proof admission', () => {
  it('coalesces pre-scan arrivals only, not next-turn requests or other clients', async () => {
    const a = fixture(), b = fixture();
    const [x,y,z] = await Promise.all([request(a.client),request(a.client),request(b.client)]);
    expect(x().isStale).toBe(false); expect(y().isStale).toBe(false); expect(z().isStale).toBe(false);
    expect(a.scan).toHaveBeenCalledTimes(1); expect(b.scan).toHaveBeenCalledTimes(1);
    (await request(a.client))();
    expect(a.scan).toHaveBeenCalledTimes(2);
    a.cold();
    expect(localRetrievalStatus(a.client)).toHaveProperty('isStale', false);
    expect(a.scan).toHaveBeenCalledTimes(3);
  });
  it('fences both queued waiters after a root ABA and a post-proof denial', async () => {
    const a = fixture();
    const first = request(a.client); const second = request(a.client);
    a.invalidate(); a.invalidate();
    const changes = await Promise.allSettled([first,second]);
    expect(changes.map(result => result.status)).toEqual(['rejected','rejected']);
    expect(a.scan).not.toHaveBeenCalled(); // a revoked admission should not start I/O
    const fresh = await request(a.client); a.deny();
    expect(fresh).toThrow('Workspace access changed');
  });
  it('recovers from a failed proof without poisoning peers or retaining old results', async () => {
    const a = fixture(); a.scan.mockImplementationOnce(() => { throw new Error('read incomplete'); });
    const joint = await Promise.allSettled([request(a.client),request(a.client)]);
    expect(joint.map(x => x.status)).toEqual(['rejected','rejected']);
    expect((await request(a.client))().isStale).toBe(false);
    expect(a.scan).toHaveBeenCalledTimes(2);
  });
  it('never shares cancelled caller state with a peer', async () => {
    const a = fixture(), controller = new AbortController();
    const call = async (signal?: AbortSignal) => { const proof = await request(a.client); signal?.throwIfAborted(); return proof(); };
    const requests = [call(controller.signal),call()]; controller.abort();
    const out = await Promise.allSettled(requests);
    expect(out.map(i => i.status)).toEqual(['rejected','fulfilled']);
    expect(a.scan).toHaveBeenCalledTimes(1);
  });
  it('performs a fresh byte proof for same-size same-mtime edits before and after a batch', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(),'ce-proof-'));
    const file = path.join(dir,'pick.ts'), stamp = new Date(1700000000000);
    try {
      const put = (text: string) => { fs.writeFileSync(file,text); fs.utimesSync(file,stamp,stamp); };
      put('AAA'); const a = fixture();
      a.scan.mockImplementation(() => ({isStale:fs.readFileSync(file,'utf8') !== 'AAA'}) as IndexStatus);
      const pair = [request(a.client),request(a.client)]; put('BBB');
      expect((await Promise.all(pair)).map(accept => accept().isStale)).toEqual([true,true]);
      put('AAA'); expect((await request(a.client))().isStale).toBe(false);
      expect(a.scan).toHaveBeenCalledTimes(2);
    } finally { fs.rmSync(file,{force:true}); fs.rmdirSync(dir); }
  });
});
