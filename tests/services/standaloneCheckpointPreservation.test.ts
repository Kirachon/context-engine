import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { PlanPersistenceService } from '../../src/mcp/services/planPersistenceService.js';
import type { EnhancedPlanOutput } from '../../src/mcp/types/planning.js';

describe('unverified standalone checkpoint preservation', () => {
  const id = 'fixture-legacy';
  const marker = 'FICTIONAL_PRIVATE_RECEIPT';
  const plan = { id, goal: 'Fictional plan', version: 1, steps: [] } as unknown as EnhancedPlanOutput;
  let root: string, plans: string, detached: string, payload: string, index: string;
  let service: PlanPersistenceService;
  function record(status = 'completed') {
    return { id, name: plan.goal, goal: plan.goal, version: 1, status, step_count: 0,
      created_at: '2026-01-01', updated_at: '2026-01-01', file_path: payload };
  }
  function writeRecord(status?: string) {
    fs.writeFileSync(index, JSON.stringify({ version: 1, plans: [record(status)], last_updated: '2026-01-01' }));
  }
  // Deliberately opaque: the original standalone writer is NOT in the repository.
  // A made-up schema must not become an execution or approval authority.
  function sentinel() { fs.writeFileSync(path.join(detached, 'opaque.bin'), marker); }
  function tree() {
    return [index, payload, path.join(detached, 'opaque.bin')].map(file =>
      createHash('sha256').update(fs.readFileSync(file)).digest('hex'));
  }
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'ce-standalone-guard-'));
    plans = path.join(root, '.context-engine-plans');
    detached = path.join(root, '.context-engine', 'plan-checkpoints');
    fs.mkdirSync(plans); fs.mkdirSync(detached, { recursive: true });
    index = path.join(plans, 'plans-index.json');
    payload = path.join(plans, id + '.plan.json');
    fs.writeFileSync(payload, JSON.stringify(plan)); writeRecord(); sentinel();
    service = new PlanPersistenceService(root);
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  it('retains the definition but never guesses standalone state, across restarts', async () => {
    const before = tree();
    for (let i = 0; i < 2; i++) {
      const s = new PlanPersistenceService(root);
      expect((await s.listPlans()).map(p => p.id)).toEqual([id]);
      expect(await s.loadPlan(id)).toMatchObject({ id });
      await expect(s.getRuntimeSnapshot(id)).rejects.toThrow(/standalone checkpoint.*cannot be verified/i);
      expect(JSON.stringify(await s.listPlans())).not.toContain(marker);
    }
    expect(tree()).toEqual(before);
  });
  it.each(['ready', 'approved', 'executing', 'completed', 'failed'])('preserves %s unbound records for recovery', async status => {
    writeRecord(status); const before = tree();
    const replacement = { ...plan, version: 2 };
    expect(await service.savePlan(replacement, { overwrite: true })).toMatchObject({ success: false, error: expect.stringMatching(/do not resave/i) });
    expect(await service.deletePlan(id)).toMatchObject({ success: false });
    expect(await service.updatePlanStatus(id, 'ready')).toMatchObject({ success: false });
    let called = false;
    await expect(service.mutateRuntime(id, () => { called = true; return { value: true, commit: true }; })).rejects.toThrow(/standalone/i);
    expect(called).toBe(false); expect(tree()).toEqual(before);
  });
  it('recognizes a standalone store that appeared after the first read', async () => {
    fs.unlinkSync(path.join(detached, 'opaque.bin')); writeRecord('ready');
    expect((await service.getRuntimeSnapshot(id))?.runtime).toBeNull();
    sentinel();
    const before = tree();
    const s2 = new PlanPersistenceService(root);
    const results = await Promise.all([
      service.savePlan({ ...plan, version: 2 }, { overwrite: true }), s2.deletePlan(id),
    ]);
    expect(results.every(result => !result.success)).toBe(true);
    expect(tree()).toEqual(before);
  });
  it('does not mistake dangling runtime fields for a bound current revision', async () => {
    const data = { ...record('ready'), runtime_digest: 'incomplete', runtime: null };
    fs.writeFileSync(index, JSON.stringify({ version: 1, plans: [data] }));
    const before = tree();
    await expect(service.getRuntimeSnapshot(id)).rejects.toThrow(/standalone/i);
    expect((await service.savePlan(plan, { overwrite: true })).success).toBe(false);
    expect((await service.deletePlan(id)).success).toBe(false);
    expect(tree()).toEqual(before);
  });
  it('keeps identified current records and new plan IDs usable', async () => {
    const current = { ...plan, id: 'new-unrelated' };
    expect((await service.savePlan(current)).success).toBe(true);
    expect((await service.getRuntimeSnapshot(current.id))?.metadata.id).toBe(current.id);
    expect((await service.savePlan({ ...current, version: 2 }, { overwrite: true })).success).toBe(true);
    expect((await service.deletePlan(current.id)).success).toBe(true);
    expect(await service.loadPlan(id)).toMatchObject({ id });
    expect(fs.readFileSync(path.join(detached, 'opaque.bin'), 'utf8')).toBe(marker);
  });
  it('leaves ready historical records usable with no standalone contents', async () => {
    writeRecord('ready'); fs.unlinkSync(path.join(detached, 'opaque.bin'));
    expect((await service.getRuntimeSnapshot(id))?.runtime).toBeNull();
    expect((await service.savePlan({ ...plan, version: 2 }, { overwrite: true })).success).toBe(true);
  });
});
