import { describe, expect, it } from 'vitest';
import { compactionWindow } from '../../src/services/conversations/compaction-window.js';
import { fairSectionBudgets } from '../../src/services/coordinator/handoff-text.js';

describe('compaction policy', () => {
  it('scales background folds by model tier and keeps the half value on small windows', () => {
    expect(compactionWindow(1_000_000)).toEqual({ blockingAt: 983_616, backgroundAt: 367_000 });
    expect(compactionWindow(200_000)).toEqual({ blockingAt: 183_616, backgroundAt: 150_000 });
    expect(compactionWindow(199_152)).toEqual({ blockingAt: 182_768, backgroundAt: 150_000 });
    expect(compactionWindow(180_000)).toEqual({ blockingAt: 163_616, backgroundAt: 130_848 });
    expect(compactionWindow(65_536)).toEqual({ blockingAt: 49_152, backgroundAt: 24_576 });
    expect(compactionWindow(32_000)).toEqual({ blockingAt: 15_616, backgroundAt: 7_808 });
    for (const window of [32_000, 65_536, 80_000, 150_000, 165_000, 180_000, 200_000]) {
      const { blockingAt, backgroundAt } = compactionWindow(window);
      expect(backgroundAt).toBeLessThan(blockingAt);
      expect(backgroundAt).toBeLessThanOrEqual(150_000);
      expect(backgroundAt).toBeGreaterThan(0);
    }
  });
});

describe('balanced section budgets', () => {
  it('water-fills section budgets with per-section caps and guaranteed minimums', () => {
    const budgets = fairSectionBudgets(
      [
        { max: 600, min: 200 },
        { max: 8_000, min: 1_600 },
        { max: 4_000, min: 800 },
        { max: 400, min: 120 },
      ],
      10_000,
    );
    expect(budgets.reduce((sum, b) => sum + b, 0)).toBe(10_000);
    expect(budgets.map((b, i) => b <= [600, 8_000, 4_000, 400][i]!)).toEqual([
      true,
      true,
      true,
      true,
    ]);
    expect(budgets[0]).toBeGreaterThanOrEqual(200);
    expect(budgets[3]).toBeGreaterThanOrEqual(120);
    // The oversized tool-step section cannot take everything: the diff section
    // still receives its full bounded share.
    expect(budgets[2]).toBe(4_000);
  });
});
