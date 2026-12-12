import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { PtySessionManager, sanitizePtyInput } from '../src/pty/pty-session-manager.js';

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
});
