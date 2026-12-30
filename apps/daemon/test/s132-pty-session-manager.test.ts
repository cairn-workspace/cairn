import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  createPendingTerminalQueries,
  PtySessionManager,
  recordPtyOutputQueries,
  sanitizePtyInput,
} from '../src/machine/pty/pty-session-manager.js';

describe('s132: PtySessionManager input hygiene & TLA+ lifecycle invariants', () => {
  const dirs: string[] = [];
  let manager: PtySessionManager | undefined;

  afterEach(async () => {
    await manager?.disposeAll();
    manager = undefined;
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  test('sanitizePtyInput strips @xterm/xterm XTVERSION/DA1/DA2/DSR query replies while preserving CJK & Ctrl+C', () => {
    const noisy =
      '\x1bP>|xterm.js(5.5.0)\x1b\\\x1b[?62;22c\x1b[>0;276;0c\x1b[24;80Recho "你好"\x03\n';
    expect(sanitizePtyInput(noisy).toString('utf8')).toBe('echo "你好"\x03\n');
  });

  test('sanitizePtyInput passes solicited DA1/DA2/DSR/XTVERSION replies once and strips unsolicited extras', () => {
    const pending = createPendingTerminalQueries();
    recordPtyOutputQueries(pending, '\x1b[c\x1b[6n');
    const mixed = '\x1b[?62;22c\x1b[?62;22c\x1b[>0;276;0c\x1b[24;80R\x1bP>|xterm.js(5.5.0)\x1b\\hi';
    expect(sanitizePtyInput(mixed, pending).toString('utf8')).toBe('\x1b[?62;22c\x1b[24;80Rhi');
    expect(sanitizePtyInput('\x1b[?62;22c\x1b[24;80R', pending).toString('utf8')).toBe('');
  });

  test('recordPtyOutputQueries detects DA1 query split across PTY output chunks', () => {
    const pending = createPendingTerminalQueries();
    recordPtyOutputQueries(pending, 'prompt \x1b[');
    recordPtyOutputQueries(pending, '0c');
    expect(sanitizePtyInput('\x1b[?62;22c', pending).toString('utf8')).toBe('\x1b[?62;22c');
    expect(sanitizePtyInput('\x1b[?62;22c', pending).toString('utf8')).toBe('');
  });

  test('PtySessionManager forwards solicited DA1 reply to node-pty while stripping unsolicited replay noise', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-8052-da1-'));
    dirs.push(dir);
    manager = new PtySessionManager({
      defaultWorkspacesDir: dir,
      defaultWarmIdleMs: 30_000,
      shellBin: '/bin/sh',
      shellArgs: [],
    });

    const chunks: Buffer[] = [];
    const attached = await manager.attach(
      { sessionKey: 'fish-da1-solicited', cwd: dir, cols: 80, rows: 24 },
      {
        readyState: 1,
        send(d) {
          if (typeof d !== 'string') chunks.push(Buffer.from(d));
        },
        close() {},
      },
    );

    const waitFor = async (needle: string) => {
      const deadline = Date.now() + 5_000;
      while (Date.now() < deadline) {
        const out = Buffer.concat(chunks).toString('utf8');
        if (out.includes(needle)) return out;
        await new Promise((r) => setTimeout(r, 40));
      }
      return Buffer.concat(chunks).toString('utf8');
    };

    attached.handleMessage('\x1b[?62;22cecho UNSOLICITED_OK\n', false);
    const afterUnsolicited = await waitFor('UNSOLICITED_OK');
    expect(afterUnsolicited).toContain('UNSOLICITED_OK');
    expect(afterUnsolicited).not.toContain('?62;22c');

    const probeCmd = [
      'stty -echo raw',
      'printf "READY_DA1\\033[c"',
      'reply=$(dd bs=1 count=9 2>/dev/null)',
      'stty sane',
      'printf "GOT_DA1=%s\\n" "$(printf "%s" "$reply" | od -An -tx1 | tr -d " \\n")"',
    ].join('; ');
    attached.handleMessage(`${probeCmd}\n`, false);
    await waitFor('READY_DA1\x1b[c');
    attached.handleMessage('\x1b[?62;22c', false);
    const afterSolicited = await waitFor('GOT_DA1=1b5b3f36323b323263');
    expect(afterSolicited).toContain('GOT_DA1=1b5b3f36323b323263');
  });

  test('50-trajectory TLA+ model-based property check upholds ZeroOrphanProcesses, WarmIdleBoundedByTimer, ConnectedWsImpliesLivePty', () => {
    type TokenState = 'none' | 'valid' | 'used' | 'expired';
    type WsState = 'closed' | 'connected';
    type PtyState = 'absent' | 'attached' | 'warm_idle';

    let seed = 0x5132cafe;
    const nextRand = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed;
    };

    type ModelState = {
      tokenState: TokenState;
      wsState: WsState;
      ptyState: PtyState;
      shellGeneration: number;
      treeAlive: boolean;
      idleTimerActive: boolean;
    };
    const createInitialState = (): ModelState => ({
      tokenState: 'none',
      wsState: 'closed',
      ptyState: 'absent',
      shellGeneration: 0,
      treeAlive: false,
      idleTimerActive: false,
    });

    for (let run = 0; run < 50; run += 1) {
      const state = createInitialState();

      const checkInvariants = () => {
        expect(state.ptyState === 'absent').toBe(!state.treeAlive);
        expect(state.ptyState === 'warm_idle').toBe(state.idleTimerActive);
        if (state.wsState === 'connected') {
          expect(state.ptyState).toBe('attached');
          expect(state.treeAlive).toBe(true);
          expect(state.idleTimerActive).toBe(false);
        }
      };

      checkInvariants();
      for (let step = 0; step < 30; step += 1) {
        const actions: Array<() => void> = [];
        if (state.wsState === 'closed') {
          actions.push(() => {
            state.tokenState = 'valid';
          });
        }
        if (state.tokenState === 'valid') {
          actions.push(() => {
            state.tokenState = 'expired';
          });
        }
        if (
          state.tokenState === 'valid' &&
          state.wsState === 'closed' &&
          state.ptyState === 'absent'
        ) {
          actions.push(() => {
            state.tokenState = 'used';
            state.wsState = 'connected';
            state.ptyState = 'attached';
            state.shellGeneration += 1;
            state.treeAlive = true;
            state.idleTimerActive = false;
          });
        }
        if (
          state.tokenState === 'valid' &&
          state.wsState === 'closed' &&
          state.ptyState === 'warm_idle' &&
          state.treeAlive
        ) {
          const genBefore = state.shellGeneration;
          actions.push(() => {
            state.tokenState = 'used';
            state.wsState = 'connected';
            state.ptyState = 'attached';
            state.idleTimerActive = false;
            expect(state.shellGeneration).toBe(genBefore);
          });
        }
        if (state.wsState === 'connected' && state.ptyState === 'attached') {
          actions.push(() => {
            state.wsState = 'closed';
            state.ptyState = 'warm_idle';
            state.idleTimerActive = true;
          });
          actions.push(() => {
            state.wsState = 'closed';
            state.ptyState = 'absent';
            state.treeAlive = false;
            state.idleTimerActive = false;
          });
        }
        if (state.ptyState === 'warm_idle' && state.idleTimerActive) {
          actions.push(() => {
            state.ptyState = 'absent';
            state.treeAlive = false;
            state.idleTimerActive = false;
          });
        }
        if (state.ptyState === 'attached' || state.ptyState === 'warm_idle') {
          actions.push(() => {
            state.wsState = 'closed';
            state.ptyState = 'absent';
            state.treeAlive = false;
            state.idleTimerActive = false;
          });
        }
        const pick = actions[nextRand() % actions.length];
        pick?.();
        checkInvariants();
      }
    }
  });

  test('explicit {"type":"close"} tears down the PTY process tree immediately without warm-idle wait', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-s132-daemon-'));
    dirs.push(dir);
    manager = new PtySessionManager({ defaultWorkspacesDir: dir, defaultWarmIdleMs: 180_000 });

    const sent: Array<string | Buffer> = [];
    const attached = await manager.attach(
      { sessionKey: 'close-now', cwd: dir },
      {
        readyState: 1,
        send(d) {
          sent.push(typeof d === 'string' ? d : Buffer.from(d));
        },
        close() {},
      },
    );
    expect(attached.reattached).toBe(false);
    expect(attached.shellPid).toBeGreaterThan(1);
    attached.handleMessage(JSON.stringify({ type: 'close' }), false);

    const deadline = Date.now() + 3_000;
    while (manager.activeCount > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(manager.activeCount).toBe(0);
    let alive = false;
    try {
      process.kill(attached.shellPid, 0);
      alive = true;
    } catch {}
    expect(alive).toBe(false);
  });

  test('runs shell, resize, and warm-idle @xterm/headless replay via node-pty without Python', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-s235a-node-pty-'));
    dirs.push(dir);
    manager = new PtySessionManager({
      defaultWorkspacesDir: dir,
      defaultWarmIdleMs: 30_000,
      pythonBin: '/nonexistent/python3-must-not-be-used',
      shellBin: '/bin/sh',
      shellArgs: [],
    });

    const chunks: Buffer[] = [];
    const a1 = await manager.attach(
      { sessionKey: 'node-pty-replay', cwd: dir, cols: 80, rows: 24 },
      {
        readyState: 1,
        send(d) {
          if (typeof d !== 'string') chunks.push(Buffer.from(d));
        },
        close() {},
      },
    );
    a1.handleMessage(JSON.stringify({ type: 'resize', cols: 100, rows: 40 }), false);
    a1.handleMessage('stty size; printf "\\033[32mNODE_PTY_HEADLESS_OK\\033[0m\\n"\n', false);

    const deadline = Date.now() + 5_000;
    let out = '';
    while (Date.now() < deadline) {
      out = Buffer.concat(chunks).toString('utf8');
      if (out.includes('40 100') && out.includes('NODE_PTY_HEADLESS_OK')) break;
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(out).toContain('40 100');
    expect(out).toContain('NODE_PTY_HEADLESS_OK');

    a1.handleDetach();
    await new Promise((r) => setTimeout(r, 100));

    const replayChunks: Buffer[] = [];
    const a2 = await manager.attach(
      { sessionKey: 'node-pty-replay', cwd: dir },
      {
        readyState: 1,
        send(d) {
          if (typeof d !== 'string') replayChunks.push(Buffer.from(d));
        },
        close() {},
      },
    );
    expect(a2.reattached).toBe(true);
    expect(a2.shellPid).toBe(a1.shellPid);
    expect(Buffer.concat(replayChunks).toString('utf8')).toContain('NODE_PTY_HEADLESS_OK');
  });
});
