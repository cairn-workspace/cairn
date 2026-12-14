import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { probeTailscalePeer, runCheck } from './prod-down-alert.mjs';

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
      const r1 = await runCheck({
        statePath,
        nowMs: t0,
        fetchImpl: failFetch,
        notifyImpl,
      });
      assert.equal(r1.status, 'down-pending');
      assert.equal(alerts.length, 0);

      const r2 = await runCheck({
        statePath,
        nowMs: t0 + 60_000,
        fetchImpl: failFetch,
        notifyImpl,
      });
      assert.equal(r2.status, 'down-pending');
      assert.equal(alerts.length, 0);

      const r3 = await runCheck({
        statePath,
        nowMs: t0 + 120_000,
        fetchImpl: failFetch,
        notifyImpl,
      });
      assert.equal(r3.status, 'alerted');
      assert.equal(alerts.length, 1);
      assert.match(alerts[0].title, /\[prod-down\]/);

      const r4 = await runCheck({
        statePath,
        nowMs: t0 + 180_000,
        fetchImpl: failFetch,
        notifyImpl,
      });
      assert.equal(r4.status, 'down-pending');
      assert.equal(alerts.length, 1);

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

  it('classifies network timeout with unreachable Tailscale peer as tailscale-link-down instead of prod-down', async () => {
    const dir = mkdtempSync(join(tmpdir(), 's188-ts-link-test-'));
    const statePath = join(dir, 'state.json');
    const alerts = [];
    const notifyImpl = (payload) => {
      alerts.push(payload);
      return [{ channel: 'github', ok: true, detail: 'issue-created' }];
    };
    const abortFetch = async () => {
      throw new Error('This operation was aborted');
    };
    try {
      const t0 = 1_700_000_000_000;
      await runCheck({
        statePath,
        nowMs: t0,
        fetchImpl: abortFetch,
        notifyImpl,
        probePeerImpl: () => ({ reachable: false, detail: 'ping timed out' }),
      });
      const r = await runCheck({
        statePath,
        nowMs: t0 + 150_000,
        fetchImpl: abortFetch,
        notifyImpl,
        probePeerImpl: () => ({ reachable: false, detail: 'ping timed out' }),
      });
      assert.equal(r.status, 'alerted');
      assert.equal(r.diagnosis, 'tailscale-link-down');
      assert.equal(alerts.length, 1);
      assert.match(alerts[0].title, /\[tailscale-link-down\]/);
      assert.doesNotMatch(alerts[0].title, /\[prod-down\]/);
      assert.match(alerts[0].body, /Tailscale peer link/i);
      assert.match(alerts[0].body, /mihomo|tailscaled/i);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('keeps prod-down classification when Tailscale peer ping succeeds but health endpoint fails', async () => {
    const dir = mkdtempSync(join(tmpdir(), 's188-prod-real-down-test-'));
    const statePath = join(dir, 'state.json');
    const alerts = [];
    const notifyImpl = (payload) => {
      alerts.push(payload);
      return [{ channel: 'github', ok: true, detail: 'issue-created' }];
    };
    const failFetch = async () => {
      throw new Error('ECONNREFUSED');
    };
    try {
      const t0 = 1_700_000_000_000;
      await runCheck({
        statePath,
        nowMs: t0,
        fetchImpl: failFetch,
        notifyImpl,
        probePeerImpl: () => ({ reachable: true, detail: 'pong via DERP(tok) in 100ms' }),
      });
      const r = await runCheck({
        statePath,
        nowMs: t0 + 150_000,
        fetchImpl: failFetch,
        notifyImpl,
        probePeerImpl: () => ({ reachable: true, detail: 'pong via DERP(tok) in 100ms' }),
      });
      assert.equal(r.status, 'alerted');
      assert.equal(r.diagnosis, 'prod-down');
      assert.equal(alerts.length, 1);
      assert.match(alerts[0].title, /\[prod-down\]/);
      assert.match(alerts[0].body, /cairn-server \/ cairn-proxy/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('treats DERP-only tailscale ping (exit 1 with pong on stdout) as reachable', () => {
    const res = probeTailscalePeer('http://gcloud-devbox.tailac09a9.ts.net:8787/health', {
      tailscaleBin: 'tailscale',
      tailscaleSocket: '',
      execImpl: () => {
        const err = new Error('Command failed: tailscale ping');
        err.stdout = 'pong from gcloud-devbox (100.106.216.59) via DERP(hkg) in 92ms\n';
        err.stderr = 'direct connection not established\n';
        throw err;
      },
    });
    assert.equal(res.reachable, true);
    assert.match(res.detail, /pong from gcloud-devbox/i);
  });
});
