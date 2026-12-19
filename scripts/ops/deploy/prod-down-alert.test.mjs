import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import {
  deriveFallbackHealthUrl,
  probeTailscalePeer,
  runCheck,
  sendOwnerAlert,
} from './prod-down-alert.mjs';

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

  it('probes Tailscale WireGuard data plane with --tsmp and falls back only when unsupported', () => {
    const seenArgs = [];
    const tsmpOk = probeTailscalePeer('http://gcloud-devbox.tailac09a9.ts.net:8787/health', {
      tailscaleBin: 'tailscale',
      tailscaleSocket: '',
      execImpl: (_bin, args) => {
        seenArgs.push(args);
        return 'pong from gcloud-devbox (100.106.216.59, 45527) via TSMP in 117ms\n';
      },
    });
    assert.equal(tsmpOk.reachable, true);
    assert.ok(seenArgs[0].includes('--tsmp'));

    const fallbackCalls = [];
    const fallbackOk = probeTailscalePeer('http://gcloud-devbox.tailac09a9.ts.net:8787/health', {
      tailscaleBin: 'tailscale',
      tailscaleSocket: '',
      execImpl: (_bin, args) => {
        fallbackCalls.push(args);
        if (args.includes('--tsmp')) {
          const err = new Error('flag provided but not defined: -tsmp');
          err.stderr = 'flag provided but not defined: -tsmp\n';
          throw err;
        }
        return 'pong from gcloud-devbox (100.106.216.59) via DERP(hkg) in 92ms\n';
      },
    });
    assert.equal(fallbackOk.reachable, true);
    assert.equal(fallbackCalls.length, 2);
    assert.ok(fallbackCalls[0].includes('--tsmp'));
    assert.ok(!fallbackCalls[1].includes('--tsmp'));
  });

  it('suppresses duplicate alerts during flapping cooldown for same diagnosis but allows escalation to a different diagnosis', async () => {
    const dir = mkdtempSync(join(tmpdir(), 's188-flap-cooldown-test-'));
    const statePath = join(dir, 'state.json');
    const alerts = [];
    const notifyImpl = (payload) => {
      alerts.push(payload);
      return [{ channel: 'github', ok: true, detail: `issue-${alerts.length}` }];
    };
    const abortFetch = async () => {
      throw new Error('This operation was aborted');
    };
    const refusedFetch = async () => {
      throw new Error('ECONNREFUSED');
    };
    const okFetch = async () => ({ status: 200 });
    const unreachablePeer = () => ({ reachable: false, detail: 'tsmp timed out' });

    try {
      const t0 = 1_700_000_000_000;
      await runCheck({
        statePath,
        nowMs: t0,
        fetchImpl: abortFetch,
        notifyImpl,
        probePeerImpl: unreachablePeer,
      });
      const firstAlert = await runCheck({
        statePath,
        nowMs: t0 + 150_000,
        fetchImpl: abortFetch,
        notifyImpl,
        probePeerImpl: unreachablePeer,
      });
      assert.equal(firstAlert.status, 'alerted');
      assert.equal(firstAlert.diagnosis, 'tailscale-link-down');
      assert.equal(alerts.length, 1);

      const briefUp = await runCheck({
        statePath,
        nowMs: t0 + 210_000,
        fetchImpl: okFetch,
        notifyImpl,
        probePeerImpl: unreachablePeer,
      });
      assert.equal(briefUp.status, 'up');

      await runCheck({
        statePath,
        nowMs: t0 + 270_000,
        fetchImpl: abortFetch,
        notifyImpl,
        probePeerImpl: unreachablePeer,
      });
      const suppressed = await runCheck({
        statePath,
        nowMs: t0 + 420_000,
        fetchImpl: abortFetch,
        notifyImpl,
        probePeerImpl: unreachablePeer,
      });
      assert.equal(suppressed.status, 'down-suppressed');
      assert.equal(suppressed.diagnosis, 'tailscale-link-down');
      assert.equal(alerts.length, 1);

      await runCheck({
        statePath,
        nowMs: t0 + 480_000,
        fetchImpl: okFetch,
        notifyImpl,
        probePeerImpl: unreachablePeer,
      });
      await runCheck({
        statePath,
        nowMs: t0 + 540_000,
        fetchImpl: refusedFetch,
        notifyImpl,
        probePeerImpl: unreachablePeer,
      });
      const escalated = await runCheck({
        statePath,
        nowMs: t0 + 690_000,
        fetchImpl: refusedFetch,
        notifyImpl,
        probePeerImpl: unreachablePeer,
      });
      assert.equal(escalated.status, 'alerted');
      assert.equal(escalated.diagnosis, 'prod-down');
      assert.equal(alerts.length, 2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('deduplicates GitHub issue creation when an open auto:failure issue with the same prefix already exists', () => {
    const calls = [];
    const channels = sendOwnerAlert({
      title: '[prod-down] Cairn prod unreachable for 2.4m',
      body: 'Target: http://gcloud-devbox.tailac09a9.ts.net:8787/health',
      platform: 'linux',
      execImpl: (_bin, args) => {
        calls.push(args);
        if (args[0] === 'issue' && args[1] === 'list') {
          return JSON.stringify([
            {
              number: 5465,
              title: '[prod-down] Cairn prod unreachable for 2.4m',
              url: 'https://github.com/xiechimon/cairn/issues/5465',
            },
          ]);
        }
        throw new Error('gh issue create should not be called when open duplicate exists');
      },
    });
    assert.equal(calls.length, 1);
    assert.equal(calls[0][1], 'list');
    assert.equal(channels[0].channel, 'github');
    assert.equal(channels[0].ok, true);
    assert.equal(channels[0].deduplicated, true);
    assert.equal(channels[0].detail, 'https://github.com/xiechimon/cairn/issues/5465');
  });

  it('derives public HTTPS Funnel fallback URL only for plain HTTP .ts.net port URLs', () => {
    assert.equal(
      deriveFallbackHealthUrl('http://gcloud-devbox.tailac09a9.ts.net:8787/health'),
      'https://gcloud-devbox.tailac09a9.ts.net/health',
    );
    assert.equal(deriveFallbackHealthUrl('https://gcloud-devbox.tailac09a9.ts.net/health'), null);
    assert.equal(deriveFallbackHealthUrl('http://127.0.0.1:8787/health'), null);
    assert.equal(deriveFallbackHealthUrl('not-a-url'), null);
  });

  it('classifies direct Tailscale timeout as tailscale-link-down when public Funnel health returns 200 even if DERP ping reports reachable', async () => {
    const dir = mkdtempSync(join(tmpdir(), 's188-funnel-test-'));
    const statePath = join(dir, 'state.json');
    const alerts = [];
    const seenUrls = [];
    const fetchImpl = async (targetUrl) => {
      seenUrls.push(targetUrl);
      if (targetUrl === 'https://gcloud-devbox.tailac09a9.ts.net/health') {
        return { status: 200 };
      }
      throw new Error('This operation was aborted');
    };
    const notifyImpl = (payload) => {
      alerts.push(payload);
      return [
        { channel: 'github', ok: true, detail: 'https://github.com/xiechimon/cairn/issues/5462' },
      ];
    };

    try {
      const t0 = 1_700_000_000_000;
      await runCheck({
        statePath,
        nowMs: t0,
        fetchImpl,
        notifyImpl,
        probePeerImpl: () => ({ reachable: true, detail: 'pong from gcloud-devbox via DERP(hkg)' }),
      });
      const res = await runCheck({
        statePath,
        nowMs: t0 + 150_000,
        fetchImpl,
        notifyImpl,
        probePeerImpl: () => ({ reachable: true, detail: 'pong from gcloud-devbox via DERP(hkg)' }),
      });
      assert.equal(res.status, 'alerted');
      assert.equal(res.diagnosis, 'tailscale-link-down');
      assert.ok(seenUrls.includes('https://gcloud-devbox.tailac09a9.ts.net/health'));
      assert.equal(alerts.length, 1);
      assert.match(alerts[0].title, /^\[tailscale-link-down\]/);
      assert.match(
        alerts[0].body,
        /public Funnel endpoint https:\/\/gcloud-devbox\.tailac09a9\.ts\.net\/health returned HTTP 200/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
