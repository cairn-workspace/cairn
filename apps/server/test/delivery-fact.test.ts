import { describe, expect, test } from 'vitest';
import { project as projectTable } from '../src/db/schema.js';
import { deliveryFact } from '../src/services/coordinator/delivery-fact.js';
import { bootServer } from './helpers.js';

const SHA = '5ffd14fd86d5e16fe79164e13db9b277bac72c80';

function factFor(
  over: Partial<Parameters<typeof deliveryFact>[0]> = {},
  baseBranch: string | null = null,
) {
  const s = bootServer();
  s.db.insert(projectTable).values({ id: 'p1', teamId: s.team.id, name: 'svc', baseBranch }).run();
  return deliveryFact({
    db: s.db,
    projectId: 'p1',
    sessionId: 'sess1',
    ship: null,
    receipt: null,
    hasChanges: true,
    ...over,
  });
}

describe('deliveryFact', () => {
  test('landed means the ship target equals the project base branch', () => {
    const landed = factFor(
      { ship: { state: 'shipped', target: 'develop', headSha: SHA, at: 1 } },
      'develop',
    );
    expect(landed.landed).toBe(true);
    expect(landed.text).toBe(`已合并到 develop (${SHA.slice(0, 12)})`);
    const notLanded = factFor(
      { ship: { state: 'shipped', target: 'main', headSha: SHA, at: 1 } },
      'develop',
    );
    expect(notLanded.landed).toBe(false);
    expect(notLanded.text).toContain('未合并到 develop');
  });

  test('a ship without a recorded target is never reported as merged', () => {
    const fact = factFor({ ship: { state: 'shipped', headSha: SHA, at: 1 } });
    expect(fact.landed).toBe(false);
    expect(fact.text).toContain('不能说已合并');
  });

  test('new commits after a landed ship are reported as unmerged work branch', () => {
    const fact = factFor({
      ship: { state: 'shipped', target: 'main', headSha: SHA, at: 1 },
      unmergedAfterShip: true,
    });
    expect(fact.landed).toBe(false);
    expect(fact.text).toContain('之后又有新改动');
    expect(fact.text).toContain('工作分支 cairn/task-sess1');
  });

  test('failed ship with commits keeps the work branch; without commits it does not', () => {
    const failed = { state: 'failed', reason: 'conflict', at: 1 } as const;
    expect(factFor({ ship: failed }).text).toBe(
      '合并失败（conflict）；改动保存在工作分支 cairn/task-sess1，尚未合并到 main',
    );
    expect(factFor({ ship: failed, hasChanges: false }).text).toBe('合并失败（conflict）');
  });

  test('an unfinished ship says so; a receipt ahead of base counts as changes', () => {
    expect(factFor({ ship: { state: 'shipping', target: 'main', at: 1 } }).text).toBe(
      '正在合并到 main，尚未完成',
    );
    const receipt = {
      branch: 'cairn/task-x',
      headSha: SHA,
      ahead: 2,
      files: [],
      pushed: true,
      reason: null,
    };
    expect(factFor({ hasChanges: false, receipt }).text).toContain('工作分支 cairn/task-x');
  });
});
