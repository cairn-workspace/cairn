export type SafeJsonResult = { ok: true; value: unknown } | { ok: false };

export function safeParseJson(raw: string): SafeJsonResult {
  try {
    return { ok: true, value: JSON.parse(raw) as unknown };
  } catch {
    return { ok: false };
  }
}

export function safeParseJsonObject(raw: string): Record<string, unknown> | null {
  const parsed = safeParseJson(raw);
  if (
    !parsed.ok ||
    parsed.value === null ||
    typeof parsed.value !== 'object' ||
    Array.isArray(parsed.value)
  ) {
    return null;
  }
  return parsed.value as Record<string, unknown>;
}
