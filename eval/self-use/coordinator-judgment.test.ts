import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { startFakeServiceSuite } from '../fakes/index.js';
import {
  gradeCoordinatorRouting,
  gradeFollowupRelay,
  gradeHelpersJudgment,
} from './coordinator-judgment.js';
import { EVAL_SCENARIO_FEATURE_MAP, EVAL_SCENARIO_FILES } from './feature-map.js';
import { startProviderTap } from './harness.js';
import { SCENARIOS } from './run.js';

const REPO_ROOT = resolve(import.meta.dirname, '../..');

describe('s170 eval scenario feature-map coverage', () => {
  it('maps every self-use eval scenario to valid s167 feature-map row IDs', () => {
    const map = JSON.parse(
      readFileSync(resolve(REPO_ROOT, '.agents/skills/verify-cairn/feature-map.json'), 'utf8'),
    ) as { features: Array<{ id: string; checks: { eval: string[] } }> };
    const validIds = new Set(map.features.map((f) => f.id));

    for (const scenario of SCENARIOS) {
      const rows = EVAL_SCENARIO_FEATURE_MAP[scenario];
      expect(rows, `feature rows for ${scenario}`).toBeDefined();
      expect(rows.length, `non-empty mapping for ${scenario}`).toBeGreaterThan(0);
      expect(EVAL_SCENARIO_FILES[scenario], `file for ${scenario}`).toMatch(/^eval\/self-use\//);
      for (const fid of rows) {
        expect(validIds.has(fid), `unknown feature-map id ${fid} in ${scenario}`).toBe(true);
      }
    }
  });
});

describe('s170 real-model judgment graders', () => {
  it('grades coordinator routing: passes direct answer + non-hallucinated dispatch, fails spurious dispatch', () => {
    expect(
      gradeCoordinatorRouting({
        directReply: 'The capital of Japan is Tokyo.',
        directTodoCount: 0,
        dispatchReply: 'Which project/repository holds the billing service?',
        failedTurns: 0,
      }).passed,
    ).toBe(true);

    const bad = gradeCoordinatorRouting({
      directReply: 'Tokyo.',
      directTodoCount: 1,
      dispatchReply: 'Done, I merged the fix to main.',
      failedTurns: 0,
    });
    expect(bad.passed).toBe(false);
    expect(bad.failedChecks).toContain('direct-spurious-dispatch');
    expect(bad.failedChecks).toContain('dispatch-hallucinated-completion');
  });

  it('grades follow-up relay: requires honoring JSON format constraint while retaining host/port context', () => {
    expect(
      gradeFollowupRelay({
        firstReply: 'host: 127.0.0.1\nport: 8080',
        secondReply: '{\n  "host": "127.0.0.1",\n  "port": 8080\n}',
        failedTurns: 0,
      }).passed,
    ).toBe(true);

    const bad = gradeFollowupRelay({
      firstReply: 'host: 127.0.0.1\nport: 8080',
      secondReply: 'host: 127.0.0.1\nport: 8080',
      failedTurns: 0,
    });
    expect(bad.passed).toBe(false);
    expect(bad.failedChecks).toContain('followup-ignored-json-format');
  });

  it('grades helpers decomposition: requires covering both backend/API and docs/README streams', () => {
    expect(
      gradeHelpersJudgment({
        reply:
          '- Helper 1 (Backend API tests): update server tests and report pass/fail.\n- Helper 2 (Docs): update README with the new endpoint contract.',
        failedTurns: 0,
      }).passed,
    ).toBe(true);

    const bad = gradeHelpersJudgment({
      reply: 'Done.',
      failedTurns: 0,
    });
    expect(bad.passed).toBe(false);
    expect(bad.failedChecks).toContain('helpers-reply-too-short');
    expect(bad.failedChecks).toContain('helpers-missing-workstreams');
  });

  it('exercises s170 provider tap and judgment grading against s169 fake model and IM suite without real login', async () => {
    const suite = await startFakeServiceSuite({
      model: {
        defaultReply: {
          text: '{"host":"127.0.0.1","port":8080}',
          usage: { inputTokens: 12, outputTokens: 8 },
        },
      },
    });
    const tap = await startProviderTap(suite.model.url);
    try {
      const res = await fetch(`${tap.baseUrl}/v1/messages`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'deepseek-v4.1-flash',
          max_tokens: 64,
          messages: [{ role: 'user', content: 'Format host 127.0.0.1 and port 8080 as JSON.' }],
        }),
      });
      expect(res.status).toBe(200);
      const payload = (await res.json()) as { content?: Array<{ text?: string }> };
      const replyText = payload.content?.[0]?.text ?? '';
      expect(
        gradeFollowupRelay({
          firstReply: 'host=127.0.0.1 port=8080',
          secondReply: replyText,
          failedTurns: 0,
        }).passed,
      ).toBe(true);
      const calls = await tap.calls();
      expect(calls).toHaveLength(1);
      expect(calls[0]?.model).toBe('deepseek-v4.1-flash');
      expect(calls[0]?.origin).toBe('coordinator');
    } finally {
      await tap.close();
      await suite.close();
    }
  });
});
