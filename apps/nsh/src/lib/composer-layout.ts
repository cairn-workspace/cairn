const WIDE_GLYPH = 15;
const NARROW_GLYPH = 8.2;
const MIN_TYPING_ROOM = 160;

export function estimatedTextWidth(text: string): number {
  let width = 0;
  for (const ch of text) width += ch.charCodeAt(0) > 0x2e7f ? WIDE_GLYPH : NARROW_GLYPH;
  return width;
}

export function composerNeedsTwoRows(input: {
  draft: string;
  placeholder: string;
  composerWidth: number;
  controlsWidth: number;
  attachments: number;
}): boolean {
  if (input.attachments > 0 || input.draft.includes("\n")) return true;
  const room = input.composerWidth - input.controlsWidth;
  const shown = input.draft.length > 0 ? input.draft : input.placeholder;
  return room < MIN_TYPING_ROOM || estimatedTextWidth(shown) > room;
}
