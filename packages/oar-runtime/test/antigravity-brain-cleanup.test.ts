import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { probeAcpAgent } from '../src/harnesses/acp/adapter.js';
import {
  cleanupNewEmptyAntigravityBrainDirs,
  snapshotAntigravityBrainDirs,
} from '../src/harnesses/acp/antigravity-brain-cleanup.js';
import { resolveOarHarnessRuntime } from '../src/harnesses/harness-registry.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('Antigravity empty brain/<uuid> probe cleanup', () => {
  test('removes only newly created empty UUID directories and preserves pre-existing, non-empty, non-UUID, and symlink entries', () => {
    const root = makeTempDir('cairn-agy-brain-unit-');
    const geminiHome = join(root, '.gemini');
    const brainDir = join(geminiHome, 'antigravity-cli', 'brain');
    mkdirSync(brainDir, { recursive: true });

    const preExistingEmpty = '11111111-1111-4111-8111-111111111111';
    const newEmpty = '22222222-2222-4222-8222-222222222222';
    const newNonEmpty = '33333333-3333-4333-8333-333333333333';
    const nonUuid = 'not-a-uuid-dir';
    const symlinkUuid = '44444444-4444-4444-8444-444444444444';
    const symlinkTarget = join(root, 'external-dir');

    mkdirSync(join(brainDir, preExistingEmpty));
    mkdirSync(symlinkTarget);

    const env = { HOME: root, GEMINI_HOME: geminiHome };
    const before = snapshotAntigravityBrainDirs(env);

    mkdirSync(join(brainDir, newEmpty));
    mkdirSync(join(brainDir, newNonEmpty));
    writeFileSync(join(brainDir, newNonEmpty, 'artifact.md'), 'keep me');
    mkdirSync(join(brainDir, nonUuid));
    symlinkSync(symlinkTarget, join(brainDir, symlinkUuid));

    const removed = cleanupNewEmptyAntigravityBrainDirs(env, before);

    expect(removed).toEqual([newEmpty]);
    expect(existsSync(join(brainDir, newEmpty))).toBe(false);
    expect(existsSync(join(brainDir, preExistingEmpty))).toBe(true);
    expect(existsSync(join(brainDir, newNonEmpty, 'artifact.md'))).toBe(true);
    expect(existsSync(join(brainDir, nonUuid))).toBe(true);
    expect(existsSync(join(brainDir, symlinkUuid))).toBe(true);
    expect(existsSync(symlinkTarget)).toBe(true);
  });

  test('probeAcpAgent sends session/close when advertised and removes leaked empty brain/<uuid> dir', async () => {
    const root = makeTempDir('cairn-acp-probe-brain-');
    const geminiHome = join(root, '.gemini');
    const brainDir = join(geminiHome, 'antigravity-cli', 'brain');
    const preExisting = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const leaked = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    mkdirSync(join(brainDir, preExisting), { recursive: true });

    const rpcLog = join(root, 'rpc.log');
    const fakeAgy = join(root, 'agy');
    writeFileSync(
      fakeAgy,
      `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const rl = require('node:readline').createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  fs.appendFileSync(${JSON.stringify(rpcLog)}, msg.method + '\\n');
  if (msg.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        protocolVersion: 1,
        agentInfo: { name: 'agy', version: '1.6.5' },
        agentCapabilities: { sessionCapabilities: { close: {} } },
      },
    }) + '\\n');
  } else if (msg.method === 'session/new') {
    fs.mkdirSync(path.join(process.env.GEMINI_HOME, 'antigravity-cli', 'brain', ${JSON.stringify(leaked)}), { recursive: true });
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0',
      id: msg.id,
      result: {
        sessionId: ${JSON.stringify(leaked)},
        configOptions: [{ id: 'model', name: 'Model', type: 'select', category: 'model', currentValue: 'm1', options: [{ value: 'm1', name: 'Model 1' }] }],
      },
    }) + '\\n');
  } else if (msg.method === 'session/close') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
  }
});
`,
    );
    chmodSync(fakeAgy, 0o755);

    const entry = await probeAcpAgent(
      {
        id: 'antigravity-acp',
        name: 'Antigravity ACP',
        command: fakeAgy,
        args: ['acp'],
        env: { HOME: root, GEMINI_HOME: geminiHome },
      },
      { cwd: root, timeoutMs: 5_000 },
    );

    expect(entry.status).toBe('available');
    const methods = readFileSync(rpcLog, 'utf8').trim().split('\n');
    expect(methods).toContain('session/close');
    expect(existsSync(join(brainDir, leaked))).toBe(false);
    expect(existsSync(join(brainDir, preExisting))).toBe(true);
  });

  test('antigravityRuntime.listModels cleans up empty brain/<uuid> dirs left behind after agy conversations clean', async () => {
    const root = makeTempDir('cairn-agy-list-models-brain-');
    const isolatedHome = join(root, 'acct-home');
    const geminiHome = join(isolatedHome, '.gemini');
    const brainDir = join(geminiHome, 'antigravity-cli', 'brain');
    const convDir = join(geminiHome, 'antigravity-cli', 'conversations');
    const preExisting = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
    const opened = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
    mkdirSync(join(brainDir, preExisting), { recursive: true });
    mkdirSync(convDir, { recursive: true });

    const fakeAgy = join(root, 'agy');
    writeFileSync(
      fakeAgy,
      `#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
if (args[0] === '--version') {
  process.stdout.write('1.6.5\\n');
  process.exit(0);
}
if (args[0] === 'conversations' && args[1] === 'clean') {
  // Reproduces real agy 1.6.5 behavior: removes conversations/<id>.db but leaves empty brain/<id> behind.
  const id = args[args.length - 1];
  const dbPath = path.join(process.env.HOME, '.gemini', 'antigravity-cli', 'conversations', id + '.db');
  fs.rmSync(dbPath, { force: true });
  process.exit(0);
}
if (args[0] === 'acp') {
  const rl = require('node:readline').createInterface({ input: process.stdin });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          protocolVersion: 1,
          agentCapabilities: { sessionCapabilities: { close: {} } },
        },
      }) + '\\n');
    } else if (msg.method === 'session/new') {
      fs.mkdirSync(path.join(process.env.GEMINI_HOME, 'antigravity-cli', 'brain', ${JSON.stringify(opened)}), { recursive: true });
      fs.writeFileSync(path.join(process.env.GEMINI_HOME, 'antigravity-cli', 'conversations', ${JSON.stringify(opened)} + '.db'), '');
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          sessionId: ${JSON.stringify(opened)},
          configOptions: [
            { id: 'model', name: 'Model', type: 'select', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Neon' }] },
          ],
        },
      }) + '\\n');
    } else if (msg.method === 'session/set_config_option') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          configOptions: [
            { id: 'model', name: 'Model', type: 'select', currentValue: 'gemini-4-neon', options: [{ value: 'gemini-4-neon', name: 'Neon' }] },
          ],
        },
      }) + '\\n');
    } else if (msg.method === 'session/close') {
      process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }) + '\\n');
    }
  });
}
`,
    );
    chmodSync(fakeAgy, 0o755);

    const rt = resolveOarHarnessRuntime('antigravity');
    if (rt.listModels === undefined) {
      throw new Error('expected antigravity runtime to expose listModels');
    }
    const res = await rt.listModels(
      { kind: 'available', via: 'executable', command: fakeAgy, version: '1.6.5' },
      {
        env: {
          HOME: isolatedHome,
          GEMINI_HOME: geminiHome,
          AGY_CLI_DISABLE_AUTO_UPDATE: 'true',
        },
        timeoutMs: 8_000,
      },
    );

    expect(res.kind).toBe('ok');
    expect(readdirSync(brainDir)).toEqual([preExisting]);
    expect(existsSync(join(brainDir, opened))).toBe(false);
  });
});
