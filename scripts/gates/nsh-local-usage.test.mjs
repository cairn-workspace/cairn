import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const SOURCE = join(
  dirname(fileURLToPath(import.meta.url)),
  '../../apps/nsh/src/lib/local-usage.ts',
);
const scan = readFileSync(SOURCE, 'utf8').split('String.raw`')[1].split('`;')[0];
const at = new Date(Date.now() - 86_400_000).toISOString();

function claudeLine(id, output, cwd) {
  const usage = `"usage":{"input_tokens":10,"cache_creation_input_tokens":3,"cache_read_input_tokens":7,"output_tokens":${output}}`;
  return `{"cwd":"${cwd}","message":{"model":"claude-opus-5-5","id":"msg_${id}",${usage}},"type":"assistant","timestamp":"${at}"}`;
}

function codexCount(total, input, cached, output) {
  return `{"timestamp":"${at}","type":"event_msg","payload":{"type":"token_count","info":{"total_token_usage":{"total_tokens":${total}},"last_token_usage":{"input_tokens":${input},"cached_input_tokens":${cached},"output_tokens":${output}}}}}`;
}

test('local usage counts each reply once and leaves Cairn own runs out', () => {
  const home = mkdtempSync(join(tmpdir(), 'nsh-local-usage-'));
  try {
    const claude = join(home, '.claude/projects/p');
    const codex = join(home, '.codex/sessions/2026');
    mkdirSync(claude, { recursive: true });
    mkdirSync(codex, { recursive: true });
    writeFileSync(
      join(claude, 'a.jsonl'),
      [
        claudeLine('1', 1, '/w/app'),
        claudeLine('1', 20, '/w/app'),
        claudeLine('2', 5, '/u/.cairn/workspaces/x'),
      ].join('\n'),
    );
    writeFileSync(
      join(codex, 'b.jsonl'),
      [
        '{"type":"turn_context","payload":{"cwd":"/w/app","model":"gpt-6.3-astra"}}',
        codexCount(110, 100, 60, 10),
        codexCount(110, 100, 60, 10),
        codexCount(150, 30, 0, 10),
      ].join('\n'),
    );
    const rows = execFileSync('/usr/bin/perl', ['-e', scan, home], { encoding: 'utf8' })
      .trim()
      .split('\n');
    const counts = rows
      .map((row) => row.split('\t'))
      .map(([tool, , model, cwd, ...n]) => [tool, model, cwd, ...n.map(Number)]);
    assert.deepEqual(counts, [
      ['claude', 'claude-opus-5-5', '/w/app', 10, 20, 7, 3],
      ['codex', 'gpt-6.3-astra', '/w/app', 70, 20, 60, 0],
    ]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
