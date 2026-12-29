const WIDE_GLYPH_PX = 15;
const NARROW_GLYPH_PX = 8.2;
const COLLAPSED_LEFT_CHROME_PX = 52;
const COLLAPSED_RIGHT_BASE_PX = 86;
const COLLAPSED_VOICE_BUTTON_PX = 34;
const COLLAPSED_EDGE_BUFFER_PX = 12;
const MIN_COLLAPSED_INPUT_ROOM_PX = 80;

export function estimatedPhoneTextWidth(text: string): number {
  let width = 0;
  for (const ch of text) {
    width += ch.charCodeAt(0) > 0x2e7f ? WIDE_GLYPH_PX : NARROW_GLYPH_PX;
  }
  return width;
}

export function availableCollapsedInputWidth(composerWidth: number, hasVoiceButton: boolean): number {
  const rightChrome = COLLAPSED_RIGHT_BASE_PX + (hasVoiceButton ? COLLAPSED_VOICE_BUTTON_PX : 0);
  const raw = composerWidth - COLLAPSED_LEFT_CHROME_PX - rightChrome - COLLAPSED_EDGE_BUFFER_PX;
  return Math.max(MIN_COLLAPSED_INPUT_ROOM_PX, raw);
}

export function phoneComposerExpanded(input: {
  draft: string;
  composerWidth: number;
  hasVoiceButton: boolean;
  attachments: number;
  hasQuote: boolean;
  hasQuestion: boolean;
  voiceActive: boolean;
  talking: boolean;
  manualExpanded: boolean;
}): boolean {
  if (
    input.voiceActive ||
    input.talking ||
    input.attachments > 0 ||
    input.hasQuote ||
    input.hasQuestion ||
    input.manualExpanded ||
    input.draft.includes("\n")
  ) {
    return true;
  }
  if (input.draft.length === 0) return false;
  const room = availableCollapsedInputWidth(input.composerWidth, input.hasVoiceButton);
  return estimatedPhoneTextWidth(input.draft) >= room;
}
