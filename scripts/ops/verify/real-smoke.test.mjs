import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, test } from 'node:test';
import { runSmoke } from './real-smoke.mjs';

const dirs = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const success = JSON.stringify({
  type: 'result',
  subtype: 'success',
  is_error: false,
  result: 'CAIRN_SMOKE_OK',
  modelUsage: { 'claude-sonnet-5-5': {} },
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-smoke-fixture-'));
  dirs.push(dir);
  const calls = [];
  const run = (argv, options) => {
    calls.push({ argv, options });
    return argv[0] === 'claude' ? success : '';
  };
  return {
    dir,
    calls,
    options: {
      env: { CAIRN_HOME: dir },
      run,
      now: () => new Date('2026-10-31T12:00:00Z'),
    },
  };
}

test('host smoke uses an isolated git repo, records the actual model and removes the sandbox', () => {
  const f = fixture();
  assert.equal(runSmoke(f.options).ok, true);
  assert.equal(f.calls[0].argv[0], 'git');
  const call = f.calls.find(({ argv }) => argv[0] === 'claude');
  assert.equal(call.argv.includes('--strict-mcp-config'), true);
  assert.deepEqual(JSON.parse(readFileSync(join(f.dir, 'smoke.json'))), {
    ok: true,
    at: '2026-10-31T12:00:00.000Z',
    model: 'claude-sonnet-5-5',
  });
  assert.throws(() => readFileSync(join(call.options.cwd, 'SMOKE.txt')), /ENOENT/);
});

for (const failure of ['command', 'malformed', 'provider', 'model']) {
  test(`${failure} failure records ok:false and cannot preserve a previous success`, () => {
    const f = fixture();
    runSmoke(f.options);
    const run = (argv, options) => {
      if (failure === 'command' && argv[0] === 'claude') throw new Error('command failed');
      if (failure === 'malformed' && argv[0] === 'claude') return '{';
      if (failure === 'provider' && argv[0] === 'claude')
        return JSON.stringify({ type: 'result', is_error: true });
      if (failure === 'model' && argv[0] === 'claude')
        return JSON.stringify({
          type: 'result',
          subtype: 'success',
          is_error: false,
          result: 'CAIRN_SMOKE_OK',
        });
      return f.options.run(argv, options);
    };
    assert.throws(() => runSmoke({ ...f.options, run }));
    assert.equal(JSON.parse(readFileSync(join(f.dir, 'smoke.json'))).ok, false);
  });
}

test('the prompt precedes variadic flags so --mcp-config cannot swallow it', () => {
  const f = fixture();
  runSmoke(f.options);
  const claude = f.calls.find(({ argv }) => argv[0] === 'claude');
  assert.equal(claude.argv[1], 'Read SMOKE.txt and reply with only its contents.');
  assert.equal(claude.argv.at(-2), '--mcp-config');
});
