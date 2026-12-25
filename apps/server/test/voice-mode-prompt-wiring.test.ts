import { VOICE_MODE_PROMPT } from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import { defaultAppendSystemPromptLoader } from '../src/services/coordinator/oar-coordinator-supervisor/prompts.js';
import { bootServer, req } from './helpers.js';

describe('VOICE_MODE_PROMPT server wiring (#6936)', () => {
  it('omits VOICE_MODE_PROMPT on standard text turns and appends it only during active voice sessions', async () => {
    const s = bootServer();
    try {
      const loader = defaultAppendSystemPromptLoader(s.db);
      const textPrompt = await loader({
        teamId: s.team.id,
        threadId: 'thread_text',
        projectId: null,
      });
      expect(textPrompt).not.toBeNull();
      expect(textPrompt).not.toContain(VOICE_MODE_PROMPT);

      const voicePrompt = await loader({
        teamId: s.team.id,
        threadId: 'thread_voice',
        projectId: null,
        voiceMode: true,
        voiceLanguage: 'en-US',
      });
      expect(voicePrompt).not.toBeNull();
      expect(voicePrompt?.startsWith(textPrompt ?? '')).toBe(true);
      expect(voicePrompt).toContain(VOICE_MODE_PROMPT);
      expect(voicePrompt).toContain('en-US');
    } finally {
      s.dispose();
    }
  });

  it('serves the additive VOICE_MODE_PROMPT via GET /api/teams/:id/voice/prompt', async () => {
    const s = bootServer();
    try {
      const res = await req(s.app, 'GET', `/api/teams/${s.team.id}/voice/prompt?lang=zh-CN`);
      expect(res.status).toBe(200);
      const body = (await res.json()) as { prompt: string; additiveOnly: boolean };
      expect(body.additiveOnly).toBe(true);
      expect(body.prompt).toContain(VOICE_MODE_PROMPT);
      expect(body.prompt).toContain('zh-CN');
    } finally {
      s.dispose();
    }
  });
});
