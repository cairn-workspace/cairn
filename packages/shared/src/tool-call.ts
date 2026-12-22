const WHITESPACE_CHAR = /\s/u;

function asRecord(value: unknown): Record<string, unknown> | null {
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed.startsWith('{')) return null;
    try {
      const parsed = JSON.parse(trimmed) as unknown;
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return parsed as Record<string, unknown>;
      }
    } catch {
      return null;
    }
  }
  return null;
}

function isWhitespace(char: string): boolean {
  return char !== '' && WHITESPACE_CHAR.test(char);
}

function isLineTerminator(char: string): boolean {
  return char === '\n' || char === '\r' || char === '\u2028' || char === '\u2029';
}

function hasLineTerminatorFrom(text: string, start: number): boolean {
  for (let index = start; index < text.length; index++) {
    if (isLineTerminator(text.charAt(index))) return true;
  }
  return false;
}

function hasLineTerminator(text: string): boolean {
  return hasLineTerminatorFrom(text, 0);
}

function skipWhitespace(text: string, start: number): number {
  let index = start;
  while (index < text.length && isWhitespace(text.charAt(index))) index++;
  return index;
}

function asciiCaseFold(char: string): string {
  return char >= 'A' && char <= 'Z' ? char.toLowerCase() : char;
}

function startsWithAsciiIgnoreCase(text: string, start: number, literal: string): boolean {
  if (start + literal.length > text.length) return false;
  for (let index = 0; index < literal.length; index++) {
    if (asciiCaseFold(text.charAt(start + index)) !== literal.charAt(index)) return false;
  }
  return true;
}

function isCairnSeparator(char: string): boolean {
  return char === ':' || char === '/' || char === '.' || char === ' ' || char === '-';
}

function matchBareCairnToolName(text: string): string | null {
  if (!startsWithAsciiIgnoreCase(text, 0, 'cairn')) return null;
  const start = 'cairn'.length;
  if (text.slice(start, start + 2) === '__') {
    const capture = text.slice(start + 2);
    return capture !== '' && !hasLineTerminator(capture) ? capture : null;
  }
  let separatorEnd = start;
  while (separatorEnd < text.length && isCairnSeparator(text.charAt(separatorEnd))) {
    separatorEnd++;
  }
  if (separatorEnd === start) return null;
  if (separatorEnd === text.length) {
    return separatorEnd - start >= 2 ? text.slice(text.length - 1) : null;
  }
  return hasLineTerminatorFrom(text, separatorEnd) ? null : text.slice(separatorEnd);
}

function matchCairnToolNamePrefix(text: string): string | null {
  for (const prefix of ['mcp__cairn__', 'mcp_cairn_']) {
    if (!startsWithAsciiIgnoreCase(text, 0, prefix)) continue;
    const capture = text.slice(prefix.length);
    if (capture !== '' && !hasLineTerminator(capture)) return capture;
  }
  return matchBareCairnToolName(text);
}

function isAsciiWordChar(char: string): boolean {
  return (
    (char >= 'a' && char <= 'z') ||
    (char >= 'A' && char <= 'Z') ||
    (char >= '0' && char <= '9') ||
    char === '_'
  );
}

function isCallMcpToolName(name: string): boolean {
  if (!startsWithAsciiIgnoreCase(name, 0, 'call_mcp_tool')) return false;
  const end = 'call_mcp_tool'.length;
  return end === name.length || !isAsciiWordChar(name.charAt(end));
}

function matchesCairnTail(text: string, start: number, closingParen: boolean): boolean {
  let index = start;
  if (closingParen && text.charAt(index) === ')') return index + 1 === text.length;
  if (!closingParen && index === text.length) return true;
  if (index >= text.length || !isWhitespace(text.charAt(index))) return false;
  index = skipWhitespace(text, index);
  if (!startsWithAsciiIgnoreCase(text, index, 'mcp')) return false;
  index += 3;
  if (closingParen && text.charAt(index) === ')') return index + 1 === text.length;
  if (!closingParen && index === text.length) return true;
  if (index >= text.length || !isWhitespace(text.charAt(index))) return false;
  index = skipWhitespace(text, index);
  if (!startsWithAsciiIgnoreCase(text, index, 'server')) return false;
  index += 6;
  return closingParen
    ? text.charAt(index) === ')' && index + 1 === text.length
    : index === text.length;
}

function matchParenthesizedCairnToolName(text: string): string | null {
  for (let position = 0; position < text.length; position++) {
    if (!startsWithAsciiIgnoreCase(text, position, '(cairn')) continue;
    if (!matchesCairnTail(text, position + '(cairn'.length, true)) continue;
    let whitespaceStart = position;
    while (whitespaceStart > 0 && isWhitespace(text.charAt(whitespaceStart - 1))) {
      whitespaceStart--;
    }
    if (whitespaceStart === position) continue;
    if (whitespaceStart === 0) {
      if (position - whitespaceStart < 2 || isLineTerminator(text.charAt(0))) return null;
      return text.slice(0, 1);
    }
    const capture = text.slice(0, whitespaceStart);
    return hasLineTerminator(capture) ? null : capture;
  }
  return null;
}

function matchCallingCairnToolName(text: string): string | null {
  if (!startsWithAsciiIgnoreCase(text, 0, 'calling')) return null;
  const callingEnd = 'calling'.length;
  const firstBody = skipWhitespace(text, callingEnd);
  if (firstBody === callingEnd) return null;
  for (let position = 0; position < text.length; position++) {
    if (!startsWithAsciiIgnoreCase(text, position, 'from')) continue;
    if (position === 0 || !isWhitespace(text.charAt(position - 1))) continue;
    let index = position + 'from'.length;
    if (index >= text.length || !isWhitespace(text.charAt(index))) continue;
    index = skipWhitespace(text, index);
    if (!startsWithAsciiIgnoreCase(text, index, 'cairn')) continue;
    if (!matchesCairnTail(text, index + 'cairn'.length, false)) continue;

    let whitespaceStart = position;
    while (whitespaceStart > 0 && isWhitespace(text.charAt(whitespaceStart - 1))) {
      whitespaceStart--;
    }
    if (whitespaceStart === callingEnd) {
      for (let captureAt = callingEnd + 1; captureAt < position - 1; captureAt++) {
        if (!isLineTerminator(text.charAt(captureAt))) return text.slice(captureAt, captureAt + 1);
      }
      return null;
    }
    const capture = text.slice(firstBody, whitespaceStart);
    if (capture === '' || hasLineTerminator(capture)) return null;
    return capture;
  }
  return null;
}

export function normalizeCairnToolName(name: string): string {
  let current = name.trim();
  for (let i = 0; i < 3; i++) {
    let next = current;
    const prefixed = matchCairnToolNamePrefix(current);
    if (prefixed !== null) next = prefixed.trim();
    if (next === current) {
      const parenthesized = matchParenthesizedCairnToolName(current);
      if (parenthesized !== null) {
        next = parenthesized.trim();
      } else {
        const calling = matchCallingCairnToolName(current);
        if (calling !== null) next = calling.trim();
      }
    }
    if (next === current) return current;
    current = next;
  }
  return current;
}

export function unwrapCairnToolCall<T extends { name: string; arguments: unknown }>(call: T): T {
  let name = normalizeCairnToolName(call.name);
  let args: unknown = call.arguments;
  let changed = name !== call.name;

  for (let depth = 0; depth < 3; depth++) {
    const record = asRecord(args);
    if (isCallMcpToolName(name) && record !== null) {
      const serverName = record.ServerName ?? record.serverName ?? record.server_name;
      const toolName = record.ToolName ?? record.toolName ?? record.tool_name;
      if (
        typeof serverName === 'string' &&
        serverName.trim().toLowerCase() === 'cairn' &&
        typeof toolName === 'string' &&
        toolName.trim() !== ''
      ) {
        name = normalizeCairnToolName(toolName);
        args = asRecord(record.Arguments ?? record.arguments) ?? {};
        changed = true;
        continue;
      }
    }
    if (name === 'call_tool' && record !== null) {
      const innerName = record.name;
      if (typeof innerName === 'string' && innerName.trim() !== '') {
        name = normalizeCairnToolName(innerName);
        args = asRecord(record.arguments) ?? {};
        changed = true;
        continue;
      }
    }
    break;
  }

  return changed ? { ...call, name, arguments: args } : call;
}
