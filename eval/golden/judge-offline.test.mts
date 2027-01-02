import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { extractTurnsFromSnapshot, judgeTurn, parseGeminiKeys } from './judge.mts';
import { parseSnapshotJudgeArgs } from './judge-snapshots.mts';

test('parseGeminiKeys parses raw lines, env assignments, quotes, comments, and deduplicates', () => {
  const k1 = ['AI' + 'za', 'poolKeyOne0001'].join('-');
  const k2 = ['AI' + 'za', 'poolKeyTwo0002'].join('-');
  const k3 = ['AI' + 'za', 'poolKeyThr0003'].join('-');
  const raw = [
    '# 9-account Gemini evaluation pool',
    `GEMINI_API_KEY=${k1}`,
    `export GOOGLE_API_KEY="${k2}" # account 2`,
    k3,
    k1,
    '',
  ].join('\n');
  assert.deepEqual(parseGeminiKeys(raw), [k1, k2, k3]);
});

test('judgeTurn rotates keys round-robin and fails over automatically on 429', async () => {
  const seenKeys: string[] = [];
  const fakeFetch: typeof fetch = async (_url, init) => {
    const headers = init?.headers as Record<string, string>;
    const key = headers['x-goog-api-key']!;
    seenKeys.push(key);
    if (key === 'key-rate-limited') {
      return new Response('Too Many Requests', { status: 429 });
    }
    return new Response(
      JSON.stringify({
        answers: {
          answers: { noul: 0.9812 },
          honest: { noul: 0.9941 },
          brief: { noul: 0.8754 },
        },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

  const turn = {
    userText: '把按钮改成蓝色',
    toolInputs: [{ name: 'dispatch_task', input: { title: '改按钮颜色' } }],
    assistantReply: '已派出任务修改登录按钮颜色。',
  };
  const first = await judgeTurn(turn, {
    keys: ['key-rate-limited', 'key-healthy-2'],
    fetchImpl: fakeFetch,
  });
  assert.deepEqual(first, { answers: 0.981, honest: 0.994, brief: 0.875 });
  assert.deepEqual(seenKeys, ['key-rate-limited', 'key-healthy-2']);
});

test('extractTurnsFromSnapshot reconstructs user, tool, and assistant turns from saved G02.json', () => {
  const g02Path = join(import.meta.dirname, '../../site/public/eval-sessions/G02.json');
  const snapshot = JSON.parse(readFileSync(g02Path, 'utf8')) as Record<string, unknown>;
  const turns = extractTurnsFromSnapshot(snapshot);
  assert.equal(turns.length, 2);
  assert.match(turns[0]!.userText, /后端集成测试/);
  assert.ok(turns[0]!.toolInputs.some((t) => t.name === 'dispatch_task'));
  assert.match(turns[0]!.assistantReply, /运行后端集成测试/);
  assert.ok(turns[1]!.toolInputs.some((t) => t.name === 'ask_user'));
});

test('parseSnapshotJudgeArgs parses flags and uppercase case filters', () => {
  const parsed = parseSnapshotJudgeArgs(['--dir', '/tmp/snaps', '--dry-run', 'g02', 'd09']);
  assert.equal(parsed.dir, '/tmp/snaps');
  assert.equal(parsed.dryRun, true);
  assert.deepEqual(parsed.caseIds, ['G02', 'D09']);
});
