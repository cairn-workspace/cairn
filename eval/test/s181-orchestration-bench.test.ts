import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

const repoRoot = resolve(import.meta.dirname, '../..');
const benchDir = join(repoRoot, 'eval', 'orchestration-bench');

describe('s181 Harbor orchestration benchmark contract', () => {
  it('provides all 4 benchmark task sets including >= 20 multi-part repo tasks', () => {
    const tb = JSON.parse(readFileSync(join(benchDir, 'tasks', 'terminal_bench.json'), 'utf8'));
    const swe = JSON.parse(readFileSync(join(benchDir, 'tasks', 'swe_bench.json'), 'utf8'));
    const multi = JSON.parse(readFileSync(join(benchDir, 'tasks', 'multi_part.json'), 'utf8'));
    const single = JSON.parse(readFileSync(join(benchDir, 'tasks', 'single_file.json'), 'utf8'));

    expect(Array.isArray(tb) && tb.length).toBeGreaterThanOrEqual(5);
    expect(Array.isArray(swe) && swe.length).toBeGreaterThanOrEqual(5);
    expect(Array.isArray(multi) && multi.length).toBeGreaterThanOrEqual(20);
    expect(Array.isArray(single) && single.length).toBeGreaterThanOrEqual(5);
    for (const item of tb) {
      expect(String(item.harbor_dataset || '')).toMatch(/^terminal-bench/);
      expect(String(item.harbor_task_name || '').length).toBeGreaterThan(0);
      expect(String(item.setup_cmd || '')).toBe('');
    }
    for (const item of swe) {
      expect(String(item.harbor_dataset || '')).toMatch(/^swebench-verified/);
      expect(String(item.harbor_task_name || '').length).toBeGreaterThan(0);
      expect(String(item.setup_cmd || '')).toBe('');
    }
  });

  it('wires Harbor Arm A vs Arm B agents, Cairn bridge, equal-cost runner, and weekly auto:failure workflow', () => {
    expect(existsSync(join(benchDir, 'harbor_agents.py'))).toBe(true);
    expect(existsSync(join(benchDir, 'cairn_bridge.ts'))).toBe(true);
    expect(existsSync(join(benchDir, 'runner.py'))).toBe(true);

    const runnerSrc = readFileSync(join(benchDir, 'runner.py'), 'utf8');
    expect(runnerSrc).toContain('compute_equal_cost_comparison');
    expect(runnerSrc).toContain('set1_terminal_bench');
    expect(runnerSrc).toContain('set2_swe_bench');

    const wfPath = join(repoRoot, '.github', 'workflows', 's181-orchestration-regression.yml');
    expect(existsSync(wfPath)).toBe(true);
    const wfSrc = readFileSync(wfPath, 'utf8');
    expect(wfSrc).toContain('auto:failure');
    expect(wfSrc).toContain('set3_multi_part');
  });
});
