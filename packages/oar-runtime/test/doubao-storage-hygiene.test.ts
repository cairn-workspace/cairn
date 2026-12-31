import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { probeAcpAgent } from '../src/harnesses/acp/adapter.js';
import {
  cleanupDoubaoProbeSession,
  formatDoubaoStorageOverflowHint,
  isDoubaoAcpAgent,
  isDoubaoStorageOverflowError,
  pruneDoubaoAcpStorageIfNeeded,
  resolveDoubaoLoginDir,
} from '../src/harnesses/acp/doubao-storage-hygiene.js';
import { resolveDoubaoBinary } from '../src/harnesses/doubao-binary.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeStorage(homeDir: string, uid: string, values: Record<string, string>): string {
  const dir = join(homeDir, '.local', 'share', 'doubao_cli', 'doubao-cli-pc-login', uid);
  mkdirSync(dir, { recursive: true });
  const filePath = join(dir, 'db_storage.json');
  writeFileSync(filePath, JSON.stringify({ version: 1, values }), 'utf8');
  return filePath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('doubao-storage-hygiene', () => {
  it('resolves cross-OS login directories and detects Doubao ACP agents', () => {
    expect(resolveDoubaoLoginDir({ HOME: '/home/u' }, 'linux')).toBe(
      '/home/u/.local/share/doubao_cli/doubao-cli-pc-login',
    );
    expect(resolveDoubaoLoginDir({ HOME: '/home/u', XDG_DATA_HOME: '/data' }, 'linux')).toBe(
      '/data/doubao_cli/doubao-cli-pc-login',
    );
    expect(resolveDoubaoLoginDir({ HOME: '/Users/u' }, 'darwin')).toBe(
      '/Users/u/Library/Application Support/doubao_cli/doubao-cli-pc-login',
    );
    expect(resolveDoubaoLoginDir({ LOCALAPPDATA: 'C:\\Users\\u\\AppData\\Local' }, 'win32')).toBe(
      'C:\\Users\\u\\AppData\\Local\\doubao_cli\\doubao-cli-pc-login',
    );
    expect(isDoubaoAcpAgent('doubao', '/usr/local/bin/other')).toBe(true);
    expect(isDoubaoAcpAgent('custom', '/opt/homebrew/bin/doubao')).toBe(true);
    expect(isDoubaoAcpAgent('codex', '/usr/local/bin/codex')).toBe(false);
  });

  it('prunes leaked ACP keys above threshold while preserving non-ACP and active session keys', () => {
    const home = makeTempDir('cairn-doubao-prune-');
    const values: Record<string, string> = {
      'samantha-web-local-file-sandbox-profile-store': 'x'.repeat(20_000),
      'agent:multi_env:default': '{"ok":true}',
      'acp:session:keep-me': JSON.stringify({ id: 'keep-me', conversationId: 'conv-keep' }),
      'acp:choices:keep-me': '{"mode":"agent"}',
      'acp:conversation:conv-keep': 'keep-me',
    };
    for (let i = 0; i < 400; i += 1) {
      values[`acp:session:old-${i}`] = JSON.stringify({
        id: `old-${i}`,
        cwd: `/tmp/deleted-eval-${i}`,
        conversationId: `conv-${i}`,
      });
      values[`acp:choices:old-${i}`] = 'c'.repeat(200);
      values[`acp:conversation:conv-${i}`] = `old-${i}`;
      values[`acp:mutation-turn:old-${i}`] = 'm'.repeat(200);
      values[`cli:latest-conv:/tmp/deleted-eval-${i}`] = JSON.stringify({
        workspace: `/tmp/deleted-eval-${i}`,
      });
    }
    const filePath = writeStorage(home, '1014187177031284', values);
    const result = pruneDoubaoAcpStorageIfNeeded({
      env: { HOME: home },
      platform: 'linux',
      thresholdBytes: 100_000,
      targetBytes: 50_000,
      preserveSessionIds: new Set(['keep-me']),
    });
    expect(result.filesPruned).toBe(1);
    expect(result.keysRemoved).toBeGreaterThanOrEqual(2_000);
    expect(result.bytesFreed).toBeGreaterThan(150_000);
    const after = JSON.parse(readFileSync(filePath, 'utf8')) as {
      values: Record<string, string>;
    };
    expect(after.values['samantha-web-local-file-sandbox-profile-store']).toHaveLength(20_000);
    expect(after.values['agent:multi_env:default']).toBe('{"ok":true}');
    expect(after.values['acp:session:keep-me']).toBeDefined();
    expect(after.values['acp:choices:keep-me']).toBeDefined();
    expect(after.values['acp:conversation:conv-keep']).toBe('keep-me');
    expect(after.values['acp:session:old-0']).toBeUndefined();
  });

  it('skips files below threshold and tolerates malformed JSON', () => {
    const home = makeTempDir('cairn-doubao-skip-');
    writeStorage(home, 'small', { 'acp:session:one': '{}' });
    const badDir = join(home, '.local', 'share', 'doubao_cli', 'doubao-cli-pc-login', 'bad');
    mkdirSync(badDir, { recursive: true });
    writeFileSync(join(badDir, 'db_storage.json'), `{not-json${' '.repeat(2_000)}`, 'utf8');
    const result = pruneDoubaoAcpStorageIfNeeded({
      env: { HOME: home },
      platform: 'linux',
      thresholdBytes: 1_000,
    });
    expect(result.filesPruned).toBe(0);
  });

  it('removes only the probe session keys after a readiness probe', () => {
    const home = makeTempDir('cairn-doubao-probe-cleanup-');
    const filePath = writeStorage(home, 'uid1', {
      'acp:session:probe-1': JSON.stringify({ id: 'probe-1', conversationId: 'conv-probe-1' }),
      'acp:choices:probe-1': '{"mode":"agent"}',
      'acp:conversation:conv-probe-1': 'probe-1',
      'acp:session:real-1': JSON.stringify({ id: 'real-1', conversationId: 'conv-real-1' }),
      'acp:choices:real-1': '{"mode":"agent"}',
      'acp:conversation:conv-real-1': 'real-1',
    });
    const removed = cleanupDoubaoProbeSession({
      sessionId: 'probe-1',
      env: { HOME: home },
      platform: 'linux',
    });
    expect(removed).toBe(3);
    const after = JSON.parse(readFileSync(filePath, 'utf8')) as {
      values: Record<string, string>;
    };
    expect(after.values['acp:session:probe-1']).toBeUndefined();
    expect(after.values['acp:choices:probe-1']).toBeUndefined();
    expect(after.values['acp:conversation:conv-probe-1']).toBeUndefined();
    expect(after.values['acp:session:real-1']).toBeDefined();
    expect(after.values['acp:conversation:conv-real-1']).toBe('real-1');
  });

  it('detects -32603 invalid argument overflow errors and formats actionable hint', () => {
    expect(
      isDoubaoStorageOverflowError(new Error('ACP JSON-RPC error -32603: "invalid argument"')),
    ).toBe(true);
    expect(isDoubaoStorageOverflowError(new Error('ACP JSON-RPC error -32603: timeout'))).toBe(
      false,
    );
    const home = makeTempDir('cairn-doubao-hint-');
    writeStorage(home, 'uid1', { big: 'a'.repeat(4 * 1024 * 1024 - 100) });
    const hint = formatDoubaoStorageOverflowHint({ env: { HOME: home }, platform: 'linux' });
    expect(hint).toContain('4 MiB');
    expect(hint).toContain('db_storage.json');
  });

  it('resolves doubao binary on macOS with minimal non-login PATH', () => {
    const root = makeTempDir('cairn-doubao-darwin-');
    const binDir = join(root, '.local', 'bin');
    mkdirSync(binDir, { recursive: true });
    const fakeBin = join(binDir, 'doubao');
    writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', 'utf8');
    chmodSync(fakeBin, 0o755);
    const resolved = resolveDoubaoBinary({
      platform: 'darwin',
      env: { HOME: root, PATH: '/usr/bin:/bin' },
    });
    expect(resolved).toBe(fakeBin);
  });

  it('recovers probeAcpAgent from a 4 MiB bloated db_storage.json and cleans up the probe session', async () => {
    const home = makeTempDir('cairn-doubao-e2e-');
    const values: Record<string, string> = {
      'agent:multi_env:default': '{"keep":true}',
    };
    const chunk = 'p'.repeat(4000);
    for (let i = 0; i < 1040; i += 1) {
      values[`acp:choices:stale-${i}`] = chunk;
    }
    const storagePath = writeStorage(home, '999', values);
    const fakeDoubao = join(home, 'doubao');
    writeFileSync(
      fakeDoubao,
      [
        '#!/usr/bin/env node',
        'if (process.argv[2] !== "acp") process.exit(0);',
        'const fs = require("node:fs");',
        'const rl = require("node:readline").createInterface({ input: process.stdin });',
        `const storagePath = ${JSON.stringify(storagePath)};`,
        'rl.on("line", (line) => {',
        '  if (!line.trim()) return;',
        '  const msg = JSON.parse(line);',
        '  if (msg.method === "initialize") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentInfo: { name: "doubao", version: "2.43.1" }, agentCapabilities: {} } }) + "\\n");',
        '  } else if (msg.method === "session/new") {',
        '    const data = JSON.parse(fs.readFileSync(storagePath, "utf8"));',
        '    data.values["acp:session:probe-e2e"] = JSON.stringify({ id: "probe-e2e", conversationId: "conv-e2e" });',
        '    data.values["acp:choices:probe-e2e"] = "{}";',
        '    data.values["acp:conversation:conv-e2e"] = "probe-e2e";',
        '    const next = JSON.stringify(data);',
        '    if (Buffer.byteLength(next, "utf8") > 4 * 1024 * 1024) {',
        '      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "\\"invalid argument\\"" } }) + "\\n");',
        '      return;',
        '    }',
        '    fs.writeFileSync(storagePath, next, "utf8");',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "probe-e2e" } }) + "\\n");',
        '  }',
        '});',
      ].join('\n'),
      'utf8',
    );
    chmodSync(fakeDoubao, 0o755);

    const entry = await probeAcpAgent(
      {
        id: 'doubao',
        name: 'Doubao',
        command: fakeDoubao,
        args: ['acp', 'serve'],
        env: { HOME: home, XDG_DATA_HOME: join(home, '.local', 'share') },
      },
      { cwd: home, timeoutMs: 5_000 },
    );
    expect(entry.status).toBe('available');
    const after = JSON.parse(readFileSync(storagePath, 'utf8')) as {
      values: Record<string, string>;
    };
    expect(after.values['agent:multi_env:default']).toBe('{"keep":true}');
    expect(after.values['acp:session:probe-e2e']).toBeUndefined();
    expect(after.values['acp:choices:probe-e2e']).toBeUndefined();
    expect(after.values['acp:conversation:conv-e2e']).toBeUndefined();
  });
});
