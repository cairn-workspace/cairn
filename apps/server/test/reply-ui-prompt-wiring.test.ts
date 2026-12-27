import { REPLY_UI_VS_HTML_PROMPT, STEP_DESCRIPTION_PROMPT } from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import { MARKED_SENTENCE_PROMPT, SUGGESTED_REPLIES_PROMPT } from '../src/prompts/coordinator.js';
import { defaultAppendSystemPromptLoader } from '../src/services/coordinator/oar-coordinator-supervisor/prompts.js';
import { buildOarAppendSystemPrompt } from '../src/services/oar/oar-control-plane-hooks.js';
import { bootServer } from './helpers.js';

describe('ReplyUi vs HTML/SVG system prompt wiring', () => {
  it('wires REPLY_UI_VS_HTML_PROMPT into Coordinator system prompt before SUGGESTED_REPLIES_PROMPT', async () => {
    const s = bootServer();
    try {
      const loader = defaultAppendSystemPromptLoader(s.db);
      const prompt = await loader({ teamId: s.team.id, threadId: 'thread-1', projectId: null });
      expect(prompt).toContain(REPLY_UI_VS_HTML_PROMPT);
      expect(prompt).toContain(STEP_DESCRIPTION_PROMPT);
      expect(prompt).toContain(MARKED_SENTENCE_PROMPT);
      expect(prompt?.endsWith(SUGGESTED_REPLIES_PROMPT)).toBe(true);
    } finally {
      s.dispose();
    }
  });

  it('keeps the whole Coordinator prompt at its size: a new rule is worked into a section, not added after it', async () => {
    const s = bootServer();
    try {
      const loader = defaultAppendSystemPromptLoader(s.db);
      const prompt = await loader({ teamId: s.team.id, threadId: 'thread-1', projectId: null });
      expect(prompt?.length).toBeLessThanOrEqual(9704);
      expect(prompt).toContain('Reminders: `automations`, never your own `schedule`.');
    } finally {
      s.dispose();
    }
  });

  it('wires REPLY_UI_VS_HTML_PROMPT into Worker appendSystemPrompt', () => {
    const s = bootServer();
    try {
      const built = buildOarAppendSystemPrompt(s.db, {
        teamId: s.team.id,
        agentId: null,
        projectId: null,
        helperPolicy: 'inherit',
      });
      expect(built.appendSystemPrompt).toContain(REPLY_UI_VS_HTML_PROMPT);
      expect(built.appendSystemPrompt).toContain(STEP_DESCRIPTION_PROMPT);
    } finally {
      s.dispose();
    }
  });
});
