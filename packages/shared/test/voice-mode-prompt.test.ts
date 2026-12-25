import { describe, expect, it } from 'vitest';
import {
  appendVoiceModePrompt,
  buildVoiceModeSystemPromptOverlay,
  extractSpokenSummary,
  VOICE_MODE_PROMPT,
} from '../src/index.js';

describe('VOICE_MODE_PROMPT and spoken TTS upgrades (#6936)', () => {
  it('guides natural concise speech, phonetic STT tolerance, and natural language switching without separate tools', () => {
    expect(VOICE_MODE_PROMPT).toContain('Voice Mode');
    expect(VOICE_MODE_PROMPT).toMatch(/concise|natural/i);
    expect(VOICE_MODE_PROMPT).toMatch(/code block|table|bullet/i);
    expect(VOICE_MODE_PROMPT).toMatch(/phonetic|transcription|speech-to-text/i);
    expect(VOICE_MODE_PROMPT).toMatch(/language/i);
    expect(VOICE_MODE_PROMPT).not.toContain('set_voice_mode_session_language');
  });

  it('loads overlay only during active voice sessions and never replaces base system prompt', () => {
    const base = 'You are the Cairn coordinator.';
    expect(buildVoiceModeSystemPromptOverlay({ active: false })).toBeNull();
    expect(appendVoiceModePrompt(base, { active: false })).toBe(base);

    const activePrompt = appendVoiceModePrompt(base, {
      active: true,
      preferredLanguage: 'zh-CN',
    });
    expect(activePrompt.startsWith(base)).toBe(true);
    expect(activePrompt).toContain(VOICE_MODE_PROMPT);
    expect(activePrompt).toContain('zh-CN');
  });

  it('strips task checkboxes, zero-width characters, and noisy ellipsis for cleaner TTS output', () => {
    const markdown = [
      '- [x] Deployed the worker fix\u200B to production...',
      '- [ ] Remaining check is queued!!',
    ].join('\n');
    const summary = extractSpokenSummary(markdown);
    expect(summary.spokenText).not.toContain('[x]');
    expect(summary.spokenText).not.toContain('[ ]');
    expect(summary.spokenText).not.toContain('\u200B');
    expect(summary.spokenText).not.toContain('...');
    expect(summary.spokenText).toContain('Deployed the worker fix');
  });
});
