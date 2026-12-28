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
    expect(landed.text).toBe(`merged into develop (${SHA.slice(0, 12)})`);
    const notLanded = factFor(
      { ship: { state: 'shipped', target: 'main', headSha: SHA, at: 1 } },
      'develop',
    );
    expect(notLanded.landed).toBe(false);
    expect(notLanded.text).toContain('not merged into develop');
  });

  test('a ship without a recorded target is never reported as merged', () => {
    const fact = factFor({ ship: { state: 'shipped', headSha: SHA, at: 1 } });
    expect(fact.landed).toBe(false);
    expect(fact.text).toContain('whether it is merged is unknown');
  });

  test('new commits after a landed ship are reported as unmerged work branch', () => {
    const fact = factFor({
      ship: { state: 'shipped', target: 'main', headSha: SHA, at: 1 },
      unmergedAfterShip: true,
    });
    expect(fact.landed).toBe(false);
    expect(fact.text).toContain('newer changes came after that');
    expect(fact.text).toContain('work branch cairn/task-sess1');
  });

  test('failed ship with commits keeps the work branch; without commits it does not', () => {
    const failed = { state: 'failed', reason: 'conflict', at: 1 } as const;
    expect(factFor({ ship: failed }).text).toBe(
      'merge failed (conflict); the changes are on work branch cairn/task-sess1, not yet merged into main',
    );
    expect(factFor({ ship: failed, hasChanges: false }).text).toBe('merge failed (conflict)');
  });

  test('an unfinished ship says so; a receipt ahead of base counts as changes', () => {
    expect(factFor({ ship: { state: 'shipping', target: 'main', at: 1 } }).text).toBe(
      'merging into main, not finished yet',
    );
    const receipt = {
      branch: 'cairn/task-x',
      headSha: SHA,
      ahead: 2,
      files: ['src/app.ts'],
      pushed: true,
      reason: null,
    };
    expect(factFor({ hasChanges: false, receipt }).text).toContain('work branch cairn/task-x');
    const emptyReceipt = {
      branch: 'cairn/task-empty',
      headSha: SHA,
      ahead: 2,
      files: [],
      pushed: false,
      reason: 'no_changes' as const,
    };
    expect(factFor({ hasChanges: false, receipt: emptyReceipt }).noChange).toBe(true);
  });

  test('classifies zero-file receipts vs protected commit_failed and file-list-unavailable receipts', () => {
    expect(factFor({ hasChanges: false, receipt: null }).noChange).toBe(true);
    expect(
      factFor({
        hasChanges: false,
        receipt: {
          branch: 'cairn/task-x',
          headSha: SHA,
          ahead: 1,
          files: [],
          pushed: false,
          reason: null,
        },
      }).noChange,
    ).toBe(true);
    expect(
      factFor({
        hasChanges: false,
        receipt: {
          branch: 'cairn/task-x',
          headSha: SHA,
          ahead: 0,
          files: [],
          pushed: false,
          reason: 'commit_failed',
          detail: 'auto-commit failed: hook',
        },
      }).noChange,
    ).toBe(true);
    expect(
      factFor({
        hasChanges: false,
        receipt: {
          branch: 'cairn/task-x',
          headSha: SHA,
          ahead: 1,
          files: [],
          pushed: false,
          reason: 'commit_failed',
        },
      }).noChange,
    ).toBeUndefined();
    expect(
      factFor({
        hasChanges: false,
        receipt: {
          branch: 'cairn/task-x',
          headSha: SHA,
          ahead: 1,
          files: [],
          pushed: false,
          reason: null,
          detail: 'file list unavailable: git diff failed',
        },
      }).noChange,
    ).toBeUndefined();
    expect(
      factFor({
        hasChanges: false,
        receipt: {
          branch: 'cairn/task-x',
          headSha: SHA,
          ahead: 1,
          files: [],
          pushed: false,
          reason: null,
          detail: 'auto-commit failed: hook',
        },
      }).noChange,
    ).toBeUndefined();
  });
});
