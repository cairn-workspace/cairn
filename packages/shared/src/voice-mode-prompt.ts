export interface VoiceModePromptOptions {
  readonly active: boolean;
  readonly preferredLanguage?: string | null;
}

export const VOICE_MODE_PROMPT = [
  '## Voice Mode (Active Spoken Session)',
  '- Speak in natural, concise conversational prose that sounds effortless when read aloud by TTS (1 to 3 short sentences for direct answers; avoid filler preambles).',
  '- Avoid unspeakable formatting in the spoken response: do not emit fenced code blocks, Markdown tables, bullet lists, raw file paths, or URLs; summarize outcomes verbally and keep details brief.',
  '- Apply phonetic speech-to-text (STT) tolerance: infer intent gracefully from homophones, clipped words, mis-transcribed technical names, or missing punctuation without correcting the user.',
  '- Switch spoken languages naturally to match the user or their explicit language request without invoking any separate language-switching tool.',
].join('\n');

const SAFE_LANGUAGE_TAG_RE = /^[A-Za-z0-9_-]{2,24}$/;

export function buildVoiceModeSystemPromptOverlay(options: VoiceModePromptOptions): string | null {
  if (!options.active) return null;
  const rawLang = options.preferredLanguage?.trim() ?? '';
  if (rawLang.length > 0 && SAFE_LANGUAGE_TAG_RE.test(rawLang)) {
    return `${VOICE_MODE_PROMPT}\n- Default spoken language for this session: ${rawLang} (switch naturally if the user speaks another language).`;
  }
  return VOICE_MODE_PROMPT;
}

export function appendVoiceModePrompt(
  baseSystemPrompt: string,
  options: VoiceModePromptOptions,
): string {
  const overlay = buildVoiceModeSystemPromptOverlay(options);
  if (overlay === null) return baseSystemPrompt;
  const trimmedBase = baseSystemPrompt.trimEnd();
  return trimmedBase.length > 0 ? `${trimmedBase}\n\n${overlay}` : overlay;
}
