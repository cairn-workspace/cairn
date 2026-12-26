const WIDE_GLYPH = 13.5;
const NARROW_GLYPH = 7.2;
const MIN_TYPING_ROOM = 160;
const BASE_CHROME_PX = 82;
const ICON_BUTTON_PX = 30;
const MODEL_BUTTON_CHROME_PX = 48;
const QUESTION_ACTIONS_DISMISSIBLE_PX = 190;
const QUESTION_ACTIONS_FIXED_PX = 100;

export const MODEL_LABEL_MAX_PX = 180;

export function estimatedTextWidth(text: string): number {
  let width = 0;
  for (const ch of text) width += ch.charCodeAt(0) > 0x2e7f ? WIDE_GLYPH : NARROW_GLYPH;
  return width;
}

export function modelButtonWidth(model: string, effort: string): number {
  return (
    MODEL_BUTTON_CHROME_PX +
    Math.min(MODEL_LABEL_MAX_PX, estimatedTextWidth(model)) +
    estimatedTextWidth(effort)
  );
}

export function mainComposerControlsWidth(input: {
  hasContextRing: boolean;
  hasVoiceButton: boolean;
  hasTtsButton?: boolean;
  question: { canDismiss: boolean } | null;
  modelLabel: string;
  effortLabel: string;
}): number {
  let width = BASE_CHROME_PX;
  if (input.hasVoiceButton) width += ICON_BUTTON_PX;
  if (input.hasTtsButton) width += ICON_BUTTON_PX;
  if (input.question) {
    width += input.question.canDismiss ? QUESTION_ACTIONS_DISMISSIBLE_PX : QUESTION_ACTIONS_FIXED_PX;
  } else {
    if (input.hasContextRing) width += ICON_BUTTON_PX;
    width += modelButtonWidth(input.modelLabel, input.effortLabel);
  }
  return width;
}

export function composerNeedsTwoRows(input: {
  draft: string;
  placeholder: string;
  composerWidth: number;
  controlsWidth: number;
  attachments: number;
  voiceActive?: boolean;
}): boolean {
  if (input.voiceActive || input.attachments > 0 || input.draft.includes("\n")) return true;
  const room = input.composerWidth - input.controlsWidth;
  const shown = input.draft.length > 0 ? input.draft : input.placeholder;
  return room < MIN_TYPING_ROOM || estimatedTextWidth(shown) > room;
}
