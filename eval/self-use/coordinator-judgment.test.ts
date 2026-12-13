import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  gradeCoordinatorRouting,
  gradeFollowupRelay,
  gradeHelpersJudgment,
} from './coordinator-judgment.js';
import { EVAL_SCENARIO_FEATURE_MAP, EVAL_SCENARIO_FILES } from './feature-map.js';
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
});
