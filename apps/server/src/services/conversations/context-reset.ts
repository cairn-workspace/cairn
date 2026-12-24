import { CONTEXT_RESET_ROW_KIND } from '@cairn/shared';

export function isContextResetContent(content: unknown): boolean {
  let parsed = content;
  if (typeof parsed === 'string') {
    const trimmed = parsed.trim();
    if (!trimmed.startsWith('{')) return false;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      return false;
    }
  }
  return (
    parsed !== null &&
    typeof parsed === 'object' &&
    !Array.isArray(parsed) &&
    (parsed as { kind?: unknown }).kind === CONTEXT_RESET_ROW_KIND
  );
}
