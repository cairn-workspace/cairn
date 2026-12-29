import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildEvalEvidenceArtifact,
  EVAL_EVIDENCE_SCHEMA_VERSION,
  validateEvalEvidenceArtifact,
} from './evidence-schema.js';

const REPO_ROOT = join(import.meta.dirname, '../..');

describe('HEAD-SHA-bound Option B eval evidence schema', () => {
  const baseSha = '1111111111111111111111111111111111111111';
  const headSha = '2222222222222222222222222222222222222222';

  it('builds and validates a 3x3 real-CLI Doubao evidence artifact bound to HEAD SHA', () => {
    const artifact = buildEvalEvidenceArtifact({
      suite: 'worker-tools',
      model: 'doubao/person-deepseek-v4-1-flash-261017',
      before: {
        gitSha: baseSha,
        runs: [
          { repeatIndex: 0, passed: false },
          { repeatIndex: 1, passed: false },
          { repeatIndex: 2, passed: true },
        ],
      },
      after: {
        gitSha: headSha,
        runs: [
          { repeatIndex: 0, passed: true },
          { repeatIndex: 1, passed: true },
          { repeatIndex: 2, passed: true },
        ],
      },
    });

    expect(artifact.schema).toBe(EVAL_EVIDENCE_SCHEMA_VERSION);
    expect(artifact.repeats).toBe(3);
    expect(artifact.before.passRate).toBeCloseTo(1 / 3, 5);
    expect(artifact.after.passRate).toBe(1);

    const verdict = validateEvalEvidenceArtifact(artifact, { expectedHeadSha: headSha });
    expect(verdict.ok).toBe(true);
    expect(verdict.errors).toEqual([]);
  });

  it('rejects missing or mismatched HEAD SHA, fewer than 3 repeats, and non-real models', () => {
    const artifact = buildEvalEvidenceArtifact({
      suite: 'worker-tools',
      model: 'mock/fake-model',
      before: {
        gitSha: 'short',
        runs: [{ repeatIndex: 0, passed: false }],
      },
      after: {
        gitSha: headSha,
        runs: [{ repeatIndex: 0, passed: true }],
      },
    });

    const verdict = validateEvalEvidenceArtifact(artifact, {
      expectedHeadSha: '3333333333333333333333333333333333333333',
    });
    expect(verdict.ok).toBe(false);
    expect(verdict.errors.some((e) => e.includes('after.gitSha'))).toBe(true);
    expect(verdict.errors.some((e) => e.includes('before.gitSha'))).toBe(true);
    expect(verdict.errors.some((e) => e.includes('repeats'))).toBe(true);
    expect(verdict.errors.some((e) => e.includes('model'))).toBe(true);
  });

  it('retires duplicate per-suite real-cli-driver copies and raw tool_call parser', () => {
    expect(existsSync(join(REPO_ROOT, 'eval/suites/worker-tools/real-cli-driver.ts'))).toBe(false);
    expect(existsSync(join(REPO_ROOT, 'eval/suites/self-evolution/real-cli-driver.ts'))).toBe(
      false,
    );
    expect(existsSync(join(REPO_ROOT, 'eval/suites/reply-drawing/model.ts'))).toBe(false);
    expect(existsSync(join(REPO_ROOT, 'eval/harness/worker-sandbox-driver.ts'))).toBe(true);
  });
});
