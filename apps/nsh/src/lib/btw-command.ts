export interface ParsedSideChatCommand {
  readonly isSideChat: boolean;
  readonly question: string;
}

export interface ParsedBtwCommand {
  readonly isBtw: boolean;
  readonly question: string;
}

const SIDE_CHAT_PREFIX_RE = /^\/(?:side-chat|btw)(?:\s+([\s\S]*))?$/i;

export function parseSideChatCommand(raw: string): ParsedSideChatCommand {
  const trimmed = raw.trim();
  const match = SIDE_CHAT_PREFIX_RE.exec(trimmed);
  if (!match) {
    return { isSideChat: false, question: "" };
  }
  return {
    isSideChat: true,
    question: (match[1] ?? "").trim(),
  };
}

export function parseBtwCommand(raw: string): ParsedBtwCommand {
  const parsed = parseSideChatCommand(raw);
  return {
    isBtw: parsed.isSideChat,
    question: parsed.question,
  };
}
