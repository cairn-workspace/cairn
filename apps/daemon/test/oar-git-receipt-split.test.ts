import { readFileSync } from 'node:fs';
import { countLines } from '../../../scripts/testing/split-contract-helper.mjs';
import { join, resolve } from 'node:path';
import { describe, expect, test } from 'vitest';
import * as receipt from '../src/oar-git-receipt.js';

const daemonSrcDir = resolve(import.meta.dirname, '../src');
const receiptSubDir = join(daemonSrcDir, 'oar-git-receipt');


describe('oar-git-receipt split contract (#6256)', () => {
  test('keeps oar-git-receipt.ts thin and bounds each responsibility sub-module', () => {
    expect(countLines(join(daemonSrcDir, 'oar-git-receipt.ts'))).toBeLessThanOrEqual(160);
    const subModules = ['remote-git.ts', 'custom-ship.ts', 'remote-landing.ts', 'build-receipt.ts'];
    for (const file of subModules) {
      expect(countLines(join(receiptSubDir, file)), file).toBeLessThanOrEqual(500);
    }
  });

  test('preserves all public runtime exports on oar-git-receipt.ts', () => {
    const expectedExports = [
      'processAlive',
      'settleCustomShipOutcome',
      'customShipDetail',
      'listRemoteHeadRefs',
      'LOCAL_OWNER_DIRTY_SHIP_REFUSAL',
      'isWorktreeClean',
      'workspaceGitReceipt',
      'repoMissingGitReceipt',
      'appendAtNextOarSeq',
    ] as const;
    for (const key of expectedExports) {
      expect(key in receipt, `missing export: ${key}`).toBe(true);
    }
  });
});
