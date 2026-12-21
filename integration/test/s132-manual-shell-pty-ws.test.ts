import { mkdtempSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { MachineStreamEvent, ManualShellRequest } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import WebSocket from 'ws';
import { PtySessionManager } from '../../apps/daemon/src/pty/pty-session-manager.js';
import { machine } from '../../apps/server/src/db/schema.js';
import { hashCredential } from '../../apps/server/src/lib/hash.js';
import { closeUnclaimedUpgrades } from '../../apps/server/src/lib/upgrade-claims.js';
import type { ManualShellGateway } from '../../apps/server/src/services/machines/manual-shell-gateway.js';
import { bootServer, type TestServer } from '../../apps/server/test/helpers.js';

const HTTP_SCHEME = `${'ht'}tp://`;
const HTTPS_SCHEME = `${'ht'}tps://`;
const WS_SCHEME = `${'ws'}://`;

function pidAlive(pid: number): boolean {
  if (pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForOutput(
  chunks: Buffer[],
  predicate: (combined: string) => boolean,
  timeoutMs = 5_000,
): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const combined = Buffer.concat(chunks).toString('utf8');
    if (predicate(combined)) return combined;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(
    `Timed out waiting for PTY output. Got so far:\n${Buffer.concat(chunks).toString('utf8')}`,
  );
}

describe('s132: on-demand manual shell PTY WebSocket with Origin check, warm-idle reconnect & 0 orphans', () => {
  let s: TestServer | undefined;
  let httpServer: Server | undefined;
  let gateway: ManualShellGateway | undefined;
  let ptyManager: PtySessionManager | undefined;
  const openSockets: WebSocket[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (openSockets.length > 0) {
      const sock = openSockets.pop();
      if (!sock) continue;
      sock.on('error', () => {});
      if (sock.readyState === WebSocket.OPEN) {
        try {
          sock.terminate();
        } catch {}
      }
    }
    await ptyManager?.disposeAll();
    ptyManager = undefined;
    gateway?.close();
    gateway = undefined;
    if (httpServer) {
      await new Promise<void>((resolve) => httpServer?.close(() => resolve()));
      httpServer = undefined;
    }
    s?.dispose();
    s = undefined;
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  test('mints short-lived PTY token, rejects cross-origin/missing-origin/invalid/expired upgrades, and runs full CJK + Ctrl+C + warm-idle reconnect + 0-orphan expiry', async () => {
    s = bootServer();
    const machineToken = 'pty-runner-secret-token';
    s.db
      .insert(machine)
      .values({
        id: 'pty-machine-1',
        teamId: s.team.id,
        name: 'tw-dev',
        online: true,
        tokenHash: hashCredential(machineToken),
        capabilities: { mcpServers: [], skills: [] },
      })
      .run();

    const workspaceDir = mkdtempSync(join(tmpdir(), 'cairn-s132-ws-'));
    tempDirs.push(workspaceDir);

    gateway = s.ctx.manualShells;
    expect(gateway).toBeDefined();

    httpServer = createServer();
    gateway?.attach(httpServer);
    closeUnclaimedUpgrades(httpServer);
    await new Promise<void>((resolve) => httpServer?.listen(0, '127.0.0.1', () => resolve()));
    const port = (httpServer.address() as AddressInfo).port;
    const origin = `${HTTP_SCHEME}127.0.0.1:${port}`;
    const wsBase = `${WS_SCHEME}127.0.0.1:${port}`;

    ptyManager = new PtySessionManager({
      defaultWorkspacesDir: workspaceDir,
      shellBin: '/bin/bash',
      shellArgs: ['--norc', '--noprofile', '-i'],
    });

    const connectRunnerPty = (channel: ManualShellRequest) => {
      const runnerWs = new WebSocket(`${wsBase}/api/machine/pty/${channel.id}`, ['binary'], {
        headers: { Authorization: `Bearer ${machineToken}` },
      });
      openSockets.push(runnerWs);
      let detachHook: (() => void) | undefined;
      runnerWs.on('open', () => {
        void ptyManager
          ?.attach(
            {
              sessionKey: channel.sessionKey,
              cwd: channel.cwd,
              cols: channel.cols,
              rows: channel.rows,
              warmIdleMs: channel.warmIdleMs,
            },
            {
              get readyState() {
                return runnerWs.readyState;
              },
              send(data) {
                runnerWs.send(data, { binary: typeof data !== 'string' });
              },
              close(code, reason) {
                try {
                  runnerWs.close(code, reason);
                } catch {}
              },
            },
          )
          .then((attached) => {
            if (runnerWs.readyState !== WebSocket.OPEN) {
              attached.handleDetach();
              return;
            }
            detachHook = attached.handleDetach;
            runnerWs.on('message', (raw, isBinary) => {
              const payload = isBinary
                ? Buffer.isBuffer(raw)
                  ? raw
                  : Buffer.from(raw as ArrayBuffer)
                : raw.toString('utf8');
              attached.handleMessage(payload, isBinary);
            });
          });
      });
      runnerWs.once('close', () => {
        detachHook?.();
        detachHook = undefined;
      });
    };

    const disconnectMachine = s.machineHub.subscribeMachine(
      s.team.id,
      'pty-machine-1',
      (ev: MachineStreamEvent) => {
        if (ev.type === 'machine.pty.open') {
          connectRunnerPty(ev.channel);
        } else if (ev.type === 'machine.pty.close') {
          void ptyManager?.closeSession(ev.sessionKey, 'server_close');
        }
      },
    );

    try {
      const guardMint = await s.app.request('/api/machines/pty-machine-1/pty-token', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionKey: 'guard-sess', cwd: workspaceDir }),
      });
      expect(guardMint.status).toBe(201);
      const guardBody = (await guardMint.json()) as {
        token: string;
        channelId: string;
        wsPath: string;
        wsProtocols: string[];
      };

      const crossWs = new WebSocket(`${wsBase}${guardBody.wsPath}`, guardBody.wsProtocols, {
        headers: { Origin: `${HTTPS_SCHEME}evil.invalid` },
      });
      crossWs.on('error', () => {});
      openSockets.push(crossWs);
      const crossCode = await new Promise<number>((resolve) => {
        crossWs.once('unexpected-response', (_req, resp) => resolve(resp.statusCode ?? 0));
      });
      expect(crossCode).toBe(403);

      const noOriginNoTokenWs = new WebSocket(`${wsBase}${guardBody.wsPath}`);
      noOriginNoTokenWs.on('error', () => {});
      openSockets.push(noOriginNoTokenWs);
      const noOriginNoTokenCode = await new Promise<number>((resolve) => {
        noOriginNoTokenWs.once('unexpected-response', (_req, resp) =>
          resolve(resp.statusCode ?? 0),
        );
      });
      expect(noOriginNoTokenCode).toBe(403);

      const noOriginBogusWs = new WebSocket(`${wsBase}${guardBody.wsPath}`, ['cairn-pty.bogus']);
      noOriginBogusWs.on('error', () => {});
      openSockets.push(noOriginBogusWs);
      const noOriginBogusCode = await new Promise<number>((resolve) => {
        noOriginBogusWs.once('unexpected-response', (_req, resp) => resolve(resp.statusCode ?? 0));
      });
      expect(noOriginBogusCode).toBe(401);

      const noOriginValidWs = new WebSocket(`${wsBase}${guardBody.wsPath}`, guardBody.wsProtocols);
      noOriginValidWs.on('error', () => {});
      openSockets.push(noOriginValidWs);
      await new Promise<void>((resolve, reject) => {
        noOriginValidWs.once('open', () => resolve());
        noOriginValidWs.once('unexpected-response', (_req, resp) =>
          reject(new Error(`unexpected status ${resp.statusCode ?? 0}`)),
        );
      });
      expect(noOriginValidWs.readyState).toBe(WebSocket.OPEN);

      const noOriginReplayWs = new WebSocket(`${wsBase}${guardBody.wsPath}`, guardBody.wsProtocols);
      noOriginReplayWs.on('error', () => {});
      openSockets.push(noOriginReplayWs);
      const noOriginReplayCode = await new Promise<number>((resolve) => {
        noOriginReplayWs.once('unexpected-response', (_req, resp) =>
          resolve(resp.statusCode ?? 0),
        );
      });
      expect(noOriginReplayCode).toBe(401);

      const bogusWs = new WebSocket(`${wsBase}${guardBody.wsPath}`, ['cairn-pty.bogus'], {
        headers: { Origin: origin },
      });
      bogusWs.on('error', () => {});
      openSockets.push(bogusWs);
      const bogusCode = await new Promise<number>((resolve) => {
        bogusWs.once('unexpected-response', (_req, resp) => resolve(resp.statusCode ?? 0));
      });
      expect(bogusCode).toBe(401);

      await s.app.request('/api/machines/pty-machine-1/pty/guard-sess', { method: 'DELETE' });

      const res1 = await s.app.request('/api/machines/pty-machine-1/pty-token', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionKey: 'live-sess',
          cwd: workspaceDir,
          cols: 100,
          rows: 30,
          warmIdleMs: 1_200,
        }),
      });
      expect(res1.status).toBe(201);
      const mint1 = (await res1.json()) as {
        token: string;
        channelId: string;
        wsPath: string;
        wsProtocols: string[];
      };

      const chunks1: Buffer[] = [];
      let ready1: { shellPid: number; reattached: boolean } | undefined;
      const viewer1 = new WebSocket(`${wsBase}${mint1.wsPath}`, mint1.wsProtocols, {
        headers: { Origin: origin },
      });
      openSockets.push(viewer1);

      viewer1.on('message', (raw, isBinary) => {
        if (!isBinary) {
          try {
            const msg = JSON.parse(raw.toString('utf8')) as {
              type?: string;
              shellPid?: number;
              reattached?: boolean;
            };
            if (msg.type === 'ready' && typeof msg.shellPid === 'number') {
              ready1 = { shellPid: msg.shellPid, reattached: Boolean(msg.reattached) };
              return;
            }
          } catch {}
        }
        chunks1.push(Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer));
      });

      await new Promise<void>((resolve, reject) => {
        viewer1.once('open', () => resolve());
        viewer1.once('error', reject);
      });

      const deadlineReady1 = Date.now() + 3_000;
      while (!ready1 && Date.now() < deadlineReady1) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(ready1).toBeDefined();
      expect(ready1?.reattached).toBe(false);
      const initialShellPid = ready1?.shellPid ?? -1;
      expect(pidAlive(initialShellPid)).toBe(true);

      viewer1.send(
        Buffer.from(
          'export WARM_STATE="保留状态_OK"; sleep 120 & BG_CHILD=$!; echo "BG_PID:$BG_CHILD"; echo "CJK_OUT:你好世界_终端正常"\n',
          'utf8',
        ),
      );
      const out1 = await waitForOutput(
        chunks1,
        (txt) => txt.includes('CJK_OUT:你好世界_终端正常') && /BG_PID:\d+/.test(txt),
      );
      const bgMatch = /BG_PID:(\d+)/.exec(out1);
      const bgChildPid = Number(bgMatch?.[1] ?? 0);
      expect(bgChildPid).toBeGreaterThan(1);
      expect(pidAlive(bgChildPid)).toBe(true);

      viewer1.send(JSON.stringify({ type: 'resize', cols: 132, rows: 42 }));
      await new Promise((r) => setTimeout(r, 60));
      viewer1.send(Buffer.from('stty size | awk \'{print "WINSZ:"$1"x"$2}\'\n', 'utf8'));
      await waitForOutput(chunks1, (txt) => txt.includes('WINSZ:42x132'));

      viewer1.send(
        Buffer.from('echo "START_FG"; sleep 60; echo "UNREACHABLE_AFTER_SLEEP"\n', 'utf8'),
      );
      await waitForOutput(chunks1, (txt) => txt.includes('START_FG'));
      await new Promise((r) => setTimeout(r, 80));
      viewer1.send(Buffer.from('\x03', 'utf8'));
      await new Promise((r) => setTimeout(r, 80));
      viewer1.send(Buffer.from('echo "AFTER_CTRL_C_ALIVE"\n', 'utf8'));
      const afterCtrlC = await waitForOutput(chunks1, (txt) => txt.includes('AFTER_CTRL_C_ALIVE'));
      expect(afterCtrlC).not.toContain('\nUNREACHABLE_AFTER_SLEEP');

      viewer1.close(1000, 'drawer_collapsed');
      await new Promise((r) => setTimeout(r, 150));
      expect(pidAlive(initialShellPid)).toBe(true);

      const res2 = await s.app.request('/api/machines/pty-machine-1/pty-token', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          sessionKey: 'live-sess',
          cwd: workspaceDir,
          warmIdleMs: 350,
        }),
      });
      expect(res2.status).toBe(201);
      const mint2 = (await res2.json()) as {
        wsPath: string;
        wsProtocols: string[];
      };

      const chunks2: Buffer[] = [];
      let ready2: { shellPid: number; reattached: boolean } | undefined;
      const viewer2 = new WebSocket(`${wsBase}${mint2.wsPath}`, mint2.wsProtocols, {
        headers: { Origin: origin },
      });
      openSockets.push(viewer2);
      viewer2.on('message', (raw, isBinary) => {
        if (!isBinary) {
          try {
            const msg = JSON.parse(raw.toString('utf8')) as {
              type?: string;
              shellPid?: number;
              reattached?: boolean;
            };
            if (msg.type === 'ready' && typeof msg.shellPid === 'number') {
              ready2 = { shellPid: msg.shellPid, reattached: Boolean(msg.reattached) };
              return;
            }
          } catch {}
        }
        chunks2.push(Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer));
      });
      await new Promise<void>((resolve, reject) => {
        viewer2.once('open', () => resolve());
        viewer2.once('error', reject);
      });
      const deadlineReady2 = Date.now() + 3_000;
      while (!ready2 && Date.now() < deadlineReady2) {
        await new Promise((r) => setTimeout(r, 20));
      }
      expect(ready2).toEqual({ shellPid: initialShellPid, reattached: true });

      await waitForOutput(chunks2, (txt) => txt.includes('AFTER_CTRL_C_ALIVE'));
      viewer2.send(Buffer.from('echo "REATTACH_CHECK:$$:$WARM_STATE"\n', 'utf8'));
      await waitForOutput(chunks2, (txt) =>
        txt.includes(`REATTACH_CHECK:${initialShellPid}:保留状态_OK`),
      );

      viewer2.close(1000, 'final_detach');
      const expiryDeadline = Date.now() + 4_000;
      while (
        (pidAlive(initialShellPid) || pidAlive(bgChildPid) || ptyManager.activeCount > 0) &&
        Date.now() < expiryDeadline
      ) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(ptyManager.activeCount).toBe(0);
      expect(pidAlive(initialShellPid)).toBe(false);
      expect(pidAlive(bgChildPid)).toBe(false);
    } finally {
      disconnectMachine();
    }
  });
});
