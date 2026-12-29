import { definitionGraphProof } from '../../../src/internal/retrieval/definitionGraphProof.js';

const disk = { graph_status:'ready' as const, payload_loaded:true, degraded_reason:null,
  manifest_generation_fingerprint:'full-manifest-a' };
const projected = { ...disk, manifest_generation_fingerprint:null, upgrade_mode:'verified_in_memory' as const,
  verified_index_generation:'projected-index-a' };
describe('definition graph access proof', () => {
  it('keeps canonical and projected authority distinct even if opaque digests coincide', () => {
    expect(definitionGraphProof(disk,'projected-index-a','projected-index-a')).toBe('canonical-manifest:full-manifest-a');
    const a = definitionGraphProof(projected,'projected-index-a','projected-index-a');
    expect(a).toBe('index-projection:projected-index-a');
    expect(definitionGraphProof({...disk,manifest_generation_fingerprint:'projected-index-a'}, 'projected-index-a', 'projected-index-a')).not.toEqual(a);
  });
  it('never promotes unbound disk or partial/stale/unverified in-memory evidence', () => {
    for (const [current,indexed] of [['changed','projected-index-a'],['projected-index-a','changed'],['changed','changed'],[null,null]]) {
      expect(definitionGraphProof(projected,current,indexed)).toBeUndefined();
    }
    for (const s of [{...projected,verified_index_generation:undefined},
      {...projected,upgrade_mode:undefined}, {...projected,payload_loaded:false},
      {...projected,graph_status:'degraded' as const}, {...projected,degraded_reason:'graph_corrupt' as const},
      {...projected,manifest_generation_fingerprint:'nonempty',verified_index_generation:undefined}]) {
      expect(definitionGraphProof(s,'projected-index-a','projected-index-a')).toBeUndefined();
    }
  });
});
