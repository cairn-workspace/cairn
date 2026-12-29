import { stripSystemReminder } from '../contracts/coordinator-responsiveness.js';

export function toolResultText(result: unknown): string | null {
  if (result == null) return null;
  if (typeof result === 'string') {
    const cleaned = stripSystemReminder(result);
    return cleaned === '' ? null : cleaned;
  }
  if (Array.isArray(result)) {
    const joined = result
      .map(toolResultText)
      .filter((s): s is string => s != null && s !== '')
      .join('\n');
    return joined === '' ? null : joined;
  }
  if (typeof result === 'object') {
    const o = result as Record<string, unknown>;
    if (typeof o.text === 'string') {
      const cleaned = stripSystemReminder(o.text);
      return cleaned === '' ? null : cleaned;
    }
    for (const key of ['content', 'output', 'stdout', 'result'] as const) {
      if (o[key] !== undefined) {
        const nested = toolResultText(o[key]);
        if (nested != null && nested !== '') return nested;
      }
    }
  }
  return null;
}

export function toolResultValue(result: unknown): unknown {
  const envelopeContent =
    result !== null &&
    typeof result === 'object' &&
    !Array.isArray(result) &&
    Array.isArray((result as { content?: unknown }).content)
      ? (result as { content: unknown[] }).content
      : null;
  const value = Array.isArray(result)
    ? toolResultText(result)
    : envelopeContent !== null
      ? toolResultText(envelopeContent)
      : result;
  if (typeof value !== 'string') return value;
  const cleaned = stripSystemReminder(value);
  if (cleaned === '') return null;
  try {
    return JSON.parse(cleaned);
  } catch {
    return null;
  }
}
