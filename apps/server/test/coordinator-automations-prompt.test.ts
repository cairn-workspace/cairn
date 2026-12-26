import { describe, expect, it } from 'vitest';
import { COORDINATOR_AUTOMATIONS_NOTE } from '../src/prompts/coordinator.js';
import { defaultAppendSystemPromptLoader } from '../src/services/coordinator/oar-coordinator-supervisor/prompts.js';
import { assertCoordinatorStablePrefix } from '../src/services/coordinator/prompt-split.js';
import { bootServer } from './helpers.js';

describe('Coordinator automations prompt guidance (#7442)', () => {
  it('routes reminders and schedules to Cairn automations instead of engine schedule tools', async () => {
    expect(() => assertCoordinatorStablePrefix(COORDINATOR_AUTOMATIONS_NOTE)).not.toThrow();
    expect(COORDINATOR_AUTOMATIONS_NOTE).toContain('`automations`');
    expect(COORDINATOR_AUTOMATIONS_NOTE).toMatch(/never.*schedule/i);

    const s = bootServer();
    try {
      const loader = defaultAppendSystemPromptLoader(s.db);
      const prompt = await loader({ teamId: s.team.id, threadId: 'thread-1', projectId: null });
      expect(prompt).toContain(COORDINATOR_AUTOMATIONS_NOTE);
    } finally {
      s.dispose();
    }
  });
});
