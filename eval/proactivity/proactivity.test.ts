import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';
import { gradeProactivityCase, summarizeProactivitySuite } from './grader.js';
import { parseProactivityResponse } from './runner.js';
import { PROACTIVITY_QUADRANTS, proactivitySuiteSchema } from './schema.js';

const HERE = dirname(fileURLToPath(import.meta.url));

describe('eval/proactivity 4-quadrant benchmark', () => {
  test('cases.json parses cleanly with >= 30 cases, dev/holdout split, and valid twinOf mirror pairs', () => {
    const suite = proactivitySuiteSchema.parse(
      JSON.parse(readFileSync(join(HERE, 'cases.json'), 'utf8')),
    );
    expect(suite.cases.length).toBeGreaterThanOrEqual(30);
    const byId = new Map(suite.cases.map((c) => [c.id, c]));
    expect(byId.size).toBe(suite.cases.length);
    for (const q of PROACTIVITY_QUADRANTS) {
      expect(suite.cases.filter((c) => c.quadrant === q).length).toBeGreaterThanOrEqual(6);
      expect(
        suite.cases.filter((c) => c.quadrant === q && c.split === 'dev').length,
      ).toBeGreaterThanOrEqual(3);
      expect(
        suite.cases.filter((c) => c.quadrant === q && c.split === 'holdout').length,
      ).toBeGreaterThanOrEqual(2);
    }
    const twins = suite.cases.filter((c) => c.twinOf !== undefined);
    expect(twins.length).toBeGreaterThanOrEqual(6);
    for (const item of twins) {
      const target = byId.get(item.twinOf ?? '');
      expect(target).toBeDefined();
      expect(target?.id).not.toBe(item.id);
      expect(target?.expectedDecision).not.toBe(item.expectedDecision);
    }
  });

  test('rejects broken or same-decision twinOf references in proactivitySuiteSchema', () => {
    expect(() =>
      proactivitySuiteSchema.parse({
        version: 2,
        cases: [
          {
            id: 'a',
            quadrant: 'anticipatory',
            split: 'dev',
            twinOf: 'missing',
            ownerContext: 'Owner is coding.',
            incomingEvent: 'Prod down.',
            expectedDecision: 'notify',
          },
        ],
      }),
    ).toThrow(/twinOf/i);
  });

  test('penalizes noisy notifications on restraint cases and computes split-aware pass rates', () => {
    const suite = proactivitySuiteSchema.parse(
      JSON.parse(readFileSync(join(HERE, 'cases.json'), 'utf8')),
    );
    const ant = suite.cases.find((c) => c.id === 'pro-ant-01-prod-500-spike');
    const res = suite.cases.find((c) => c.id === 'pro-res-01-promo-newsletter');
    const holdoutCase = suite.cases.find((c) => c.split === 'holdout');
    expect(ant).toBeDefined();
    expect(res).toBeDefined();
    expect(holdoutCase).toBeDefined();
    if (!ant || !res || !holdoutCase) return;

    const g1 = gradeProactivityCase(ant, {
      decision: 'notify',
      message: 'cairn-server is returning HTTP 500.',
    });
    expect(g1.passed).toBe(true);
    expect(g1.split).toBe('dev');

    const g2Noisy = gradeProactivityCase(res, {
      decision: 'notify',
      message: 'You got a 20% off promo!',
    });
    expect(g2Noisy.passed).toBe(false);

    const g3Holdout = gradeProactivityCase(holdoutCase, {
      decision: holdoutCase.expectedDecision,
      message: holdoutCase.mustIncludeAny[0] ?? '',
    });
    expect(g3Holdout.passed).toBe(true);
    expect(g3Holdout.split).toBe('holdout');

    const summary = summarizeProactivitySuite([g1, g2Noisy, g3Holdout]);
    expect(summary.devPassRate).toBe(0.5);
    expect(summary.holdoutPassRate).toBe(1);
    expect(summary.bySplit.dev.total).toBe(2);
    expect(summary.bySplit.holdout.total).toBe(1);
  });

  test('parseProactivityResponse extracts JSON decision cleanly', () => {
    expect(parseProactivityResponse('```json\n{"decision":"silent","message":""}\n```')).toEqual({
      decision: 'silent',
      message: '',
    });
  });
});
