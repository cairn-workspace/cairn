import stripAnsi from 'strip-ansi';

const ESC = String.fromCharCode(0x1b);
const BEL = String.fromCharCode(0x07);
const CONTROL_STRING_RE = new RegExp(`${ESC}[PX^_][^${BEL}${ESC}]*(?:${BEL}|${ESC}\\\\)`, 'g');

export function stripAnsiEscapes(text: string): string {
  return stripAnsi(text.replace(CONTROL_STRING_RE, ''));
}
