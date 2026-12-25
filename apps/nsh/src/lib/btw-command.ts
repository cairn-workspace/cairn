export interface ParsedBtwCommand {
  readonly isBtw: boolean;
  readonly question: string;
}

const BTW_PREFIX_RE = /^\/btw(?:\s+([\s\S]*))?$/i;

/**
 * Parses a composer message for the `/btw <question>` ephemeral side-question prefix.
 */
export function parseBtwCommand(raw: string): ParsedBtwCommand {
  const trimmed = raw.trim();
  const match = BTW_PREFIX_RE.exec(trimmed);
  if (!match) {
    return { isBtw: false, question: "" };
  }
  return {
    isBtw: true,
    question: (match[1] ?? "").trim(),
  };
}
