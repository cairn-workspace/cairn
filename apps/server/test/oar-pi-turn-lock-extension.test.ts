import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, test } from 'vitest';
import {
  CAIRN_TURN_LOCK_ENV,
  CAIRN_TURN_LOCK_EXTENSION_SOURCE,
  writeTurnLockFile,
} from '../src/services/oar-pi-turn-lock-extension.js';

const tempDirs: string[] = [];

afterEach(() => {
  delete process.env[CAIRN_TURN_LOCK_ENV];
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

type ToolCallHandler = (event: {
  toolName?: string;
}) => { block?: boolean; reason?: string } | undefined;

describe('oar-pi-turn-lock-extension lock labels and open state', () => {
  test('maps locked:* states to exact turn labels, falls back on empty tool name, and permits open turns', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-turn-lock-ext-labels-'));
    tempDirs.push(dir);
    const extPath = join(dir, 'cairn-turn-lock.mjs');
    writeFileSync(extPath, CAIRN_TURN_LOCK_EXTENSION_SOURCE, 'utf8');

    const lockFile = join(dir, 'locks', 'sess-ext.lock');
    process.env[CAIRN_TURN_LOCK_ENV] = lockFile;

    const mod = (await import(
      `${pathToFileURL(extPath).href}?t=${Date.now()}-${Math.random()}`
    )) as {
      default: (pi: { on: (event: string, handler: ToolCallHandler) => void }) => void;
    };
    let onToolCall: ToolCallHandler | undefined;
    mod.default({
      on(event, handler) {
        if (event === 'tool_call') onToolCall = handler;
      },
    });
    expect(onToolCall).toBeDefined();

    const cases = [
      ['locked:mail', 'mail'],
      ['locked:memory-edit', 'memory-edit'],
      ['locked:report', 'report'],
      ['locked', 'restricted'],
    ] as const;

    for (const [state, label] of cases) {
      writeTurnLockFile(lockFile, state);
      expect(onToolCall?.({ toolName: 'bash' })).toEqual({
        block: true,
        reason: `${label} turn cannot call bash`,
      });
      expect(onToolCall?.({ toolName: '' })).toEqual({
        block: true,
        reason: `${label} turn cannot call tool`,
      });
    }

    writeTurnLockFile(lockFile, 'open');
    expect(onToolCall?.({ toolName: 'bash' })).toBeUndefined();
  });
});
