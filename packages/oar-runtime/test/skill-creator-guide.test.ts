import { describe, expect, test } from 'vitest';
import { SKILL_CREATOR_SKILL_MD } from '../src/skills/skill-creator/index.js';

describe('SKILL_CREATOR_SKILL_MD script-aware self-evolution guide (#7118)', () => {
  test('documents executable scripts, CLI composition, secret hygiene, dry-run, rollback, and proactive suggestions', () => {
    expect(SKILL_CREATOR_SKILL_MD).toMatch(/executable:\s*true|scripts\//i);
    expect(SKILL_CREATOR_SKILL_MD).toMatch(/cairn skills/i);
    expect(SKILL_CREATOR_SKILL_MD).toMatch(/secret|credential|token/i);
    expect(SKILL_CREATOR_SKILL_MD).toMatch(/dry[- ]run/i);
    expect(SKILL_CREATOR_SKILL_MD).toMatch(/rollback/i);
    expect(SKILL_CREATOR_SKILL_MD).toMatch(/proactive|reusable/i);
  });
});
