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

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  delete process.env[CAIRN_TURN_LOCK_ENV];
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

type ToolCallHandler = (event: {
  toolName: string;
}) => { block?: boolean; reason?: string } | undefined;

async function loadExtension(extPath: string) {
  const mod = (await import(`${pathToFileURL(extPath).href}?t=${Date.now()}-${Math.random()}`)) as {
    default: (pi: { on: (event: string, handler: ToolCallHandler) => void }) => void;
  };
  const handlers = new Map<string, ToolCallHandler>();
  mod.default({
    on(event, handler) {
      handlers.set(event, handler);
    },
  });
  return handlers;
}

describe('cairn-turn-lock Pi extension', () => {
  test('blocks native/unknown tools when locked or missing, allows mcp__/codemode/tool_search, and allows all when open', async () => {
    const dir = makeTempDir('cairn-turn-lock-ext-');
    const extPath = join(dir, 'cairn-turn-lock.mjs');
    writeFileSync(extPath, CAIRN_TURN_LOCK_EXTENSION_SOURCE, 'utf8');

    const lockFile = join(dir, 'locks', 'sess-1.lock');
    process.env[CAIRN_TURN_LOCK_ENV] = lockFile;

    const handlers = await loadExtension(extPath);
    const onToolCall = handlers.get('tool_call');
    expect(onToolCall).toBeDefined();

    // Missing lock file => fail closed
    expect(onToolCall?.({ toolName: 'bash' })).toEqual(
      expect.objectContaining({ block: true, reason: expect.stringContaining('bash') }),
    );

    // Locked => blocks every native and unknown tool
    writeTurnLockFile(lockFile, 'locked');
    for (const toolName of [
      'bash',
      'read',
      'edit',
      'write',
      'grep',
      'find',
      'ls',
      'powershell',
      'unknown_tool',
    ]) {
      expect(onToolCall?.({ toolName })).toEqual(
        expect.objectContaining({ block: true, reason: expect.stringContaining(toolName) }),
      );
    }

    // Allowed passthrough tools even when locked
    for (const toolName of ['mcp__cairn__dispatch_task', 'codemode', 'tool_search']) {
      expect(onToolCall?.({ toolName })).toBeUndefined();
    }

    // Open => allows native tools
    writeTurnLockFile(lockFile, 'open');
    expect(onToolCall?.({ toolName: 'bash' })).toBeUndefined();
    expect(onToolCall?.({ toolName: 'read' })).toBeUndefined();
    expect(onToolCall?.({ toolName: 'write' })).toBeUndefined();
  });

  test('reports accurate block reasons for mail, memory-edit, and report turn locks', async () => {
    const dir = makeTempDir('cairn-turn-lock-kinds-');
    const extPath = join(dir, 'cairn-turn-lock.mjs');
    writeFileSync(extPath, CAIRN_TURN_LOCK_EXTENSION_SOURCE, 'utf8');

    const lockFile = join(dir, 'locks', 'sess-kinds.lock');
    process.env[CAIRN_TURN_LOCK_ENV] = lockFile;

    const handlers = await loadExtension(extPath);
    const onToolCall = handlers.get('tool_call');
    expect(onToolCall).toBeDefined();

    for (const [state, expectedReason] of [
      ['locked:mail', 'mail turn cannot call bash'],
      ['locked:memory-edit', 'memory-edit turn cannot call bash'],
      ['locked:report', 'report turn cannot call bash'],
    ] as const) {
      writeTurnLockFile(lockFile, state);
      expect(onToolCall?.({ toolName: 'bash' })).toEqual({
        block: true,
        reason: expectedReason,
      });
      expect(onToolCall?.({ toolName: 'mcp__cairn__memory_write' })).toBeUndefined();
    }
  });

  test('does not register any handler when CAIRN_TURN_LOCK_FILE is unset', async () => {
    const dir = makeTempDir('cairn-turn-lock-unset-');
    const extPath = join(dir, 'cairn-turn-lock.mjs');
    writeFileSync(extPath, CAIRN_TURN_LOCK_EXTENSION_SOURCE, 'utf8');
    delete process.env[CAIRN_TURN_LOCK_ENV];

    const handlers = await loadExtension(extPath);
    expect(handlers.size).toBe(0);
  });
});
