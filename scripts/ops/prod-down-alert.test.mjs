import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { runCheck } from './prod-down-alert.mjs';

describe('s188 prod-down-alert external watchdog', () => {
  it('stays quiet for transient <2m outage, fires once at >=2m, and resets on recovery', async () => {
    const dir = mkdtempSync(join(tmpdir(), 's188-alert-test-'));
    const statePath = join(dir, 'state.json');
    const alerts = [];
    const notifyImpl = (payload) => {
      alerts.push(payload);
      return [
        { channel: 'github', ok: true, detail: 'https://github.com/xiechimon/cairn/issues/999' },
      ];
    };
    const failFetch = async () => {
      throw new Error('ECONNREFUSED');
    };
    const okFetch = async () => ({ status: 200 });

    try {
      const t0 = 1_700_000_000_000;
      // Minute 0: first failure -> pending, no alert yet.
      const r1 = await runCheck({
        statePath,
        nowMs: t0,
        fetchImpl: failFetch,
        notifyImpl,
      });
      assert.equal(r1.status, 'down-pending');
      assert.equal(alerts.length, 0);

      // Minute 1: still <2m -> pending, no alert yet.
      const r2 = await runCheck({
        statePath,
        nowMs: t0 + 60_000,
        fetchImpl: failFetch,
        notifyImpl,
      });
      assert.equal(r2.status, 'down-pending');
      assert.equal(alerts.length, 0);

      // Minute 2: >=2m -> alerts once.
      const r3 = await runCheck({
        statePath,
        nowMs: t0 + 120_000,
        fetchImpl: failFetch,
        notifyImpl,
      });
      assert.equal(r3.status, 'alerted');
      assert.equal(alerts.length, 1);
      assert.match(alerts[0].title, /\[prod-down\]/);

      // Minute 3: still down -> does not spam duplicate alerts.
      const r4 = await runCheck({
        statePath,
        nowMs: t0 + 180_000,
        fetchImpl: failFetch,
        notifyImpl,
      });
      assert.equal(r4.status, 'down-pending');
      assert.equal(alerts.length, 1);

      // Minute 4: recovers -> resets state.
      const r5 = await runCheck({
        statePath,
        nowMs: t0 + 240_000,
        fetchImpl: okFetch,
        notifyImpl,
      });
      assert.equal(r5.status, 'up');
      assert.equal(r5.recoveredFromAlert, true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fires a drill alert without corrupting production state', async () => {
    const dir = mkdtempSync(join(tmpdir(), 's188-drill-test-'));
    const statePath = join(dir, 'state.json');
    const alerts = [];
    try {
      const r = await runCheck({
        statePath,
        drill: true,
        notifyImpl: (payload) => {
          alerts.push(payload);
          return [{ channel: 'github', ok: true, detail: 'drill-ok' }];
        },
      });
      assert.equal(r.status, 'alerted');
      assert.equal(alerts.length, 1);
      assert.match(alerts[0].title, /\[DRILL\]/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
