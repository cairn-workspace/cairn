import { describe, expect, it } from 'vitest';
import { COORDINATOR_PROTOCOL_PROMPT } from '../src/prompts/coordinator.js';
import { defaultAppendSystemPromptLoader } from '../src/services/coordinator/oar-coordinator-supervisor/prompts.js';
import { bootServer } from './helpers.js';

const SIZE = { protocol: 1532, whole: 10338 };

const grown = (name: keyof typeof SIZE, length: number) =>
  `The Coordinator ${name} prompt grew to ${length} characters (recorded: ${SIZE[name]}). Work the rule into the line it belongs to and cut what is said twice. If an important rule still needs the room, keep the rule and raise SIZE.${name} in this change, with the real-model result before and after in the PR. See docs/ops/prompts.md.`;

describe('Coordinator prompt size', () => {
  it('grows only on purpose', async () => {
    const s = bootServer();
    try {
      const whole = await defaultAppendSystemPromptLoader(s.db)({
        teamId: s.team.id,
        threadId: 'thread-1',
        projectId: null,
      });
      const sizes = { protocol: COORDINATOR_PROTOCOL_PROMPT.length, whole: whole?.length ?? 0 };
      expect(sizes.protocol, grown('protocol', sizes.protocol)).toBeLessThanOrEqual(SIZE.protocol);
      expect(sizes.whole, grown('whole', sizes.whole)).toBeLessThanOrEqual(SIZE.whole);
    } finally {
      s.dispose();
    }
  });

  it('keeps the reminder rule in the protocol', () => {
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain(
      'Reminders/cron: `automations`, never own `schedule`.',
    );
  });
});
