interface OpenFence {
  marker: string;
  char: '`' | '~';
  length: number;
  info: string;
}

const FENCE_OPEN_RE = /^[ \t]{0,3}(`{3,}|~{3,})([^\r\n]*)$/;

function updateFenceState(line: string, current: OpenFence | null): OpenFence | null {
  const match = FENCE_OPEN_RE.exec(line);
  if (match === null) return current;
  const marker = match[1] ?? '';
  const info = (match[2] ?? '').trimEnd();
  const char = marker[0] as '`' | '~';
  if (current === null) {
    if (char === '`' && info.includes('`')) return null;
    return { marker, char, length: marker.length, info };
  }
  if (char === current.char && marker.length >= current.length && info.trim() === '') {
    return null;
  }
  return current;
}

function scanFenceState(text: string, initial: OpenFence | null): OpenFence | null {
  let state = initial;
  for (const line of text.split('\n')) {
    state = updateFenceState(line, state);
  }
  return state;
}

function closingFenceFor(fence: OpenFence): string {
  return `\n${fence.char.repeat(fence.length)}`;
}

function openingFenceFor(fence: OpenFence): string {
  return `${fence.char.repeat(fence.length)}${fence.info}\n`;
}

/**
 * Splits markdown text into chunks of at most `limit` characters without leaving
 * unclosed fenced code blocks across chunk boundaries.
 */
export function chunkMarkdownCodeFenceSafe(text: string, limit: number): string[] {
  const normalized = String(text);
  if (normalized === '') return [];
  if (limit <= 0 || normalized.length <= limit) return [normalized];

  const chunks: string[] = [];
  let rest = normalized;
  let openFence: OpenFence | null = null;

  while (rest !== '') {
    const prefix = openFence === null ? '' : openingFenceFor(openFence);
    const available = Math.max(1, limit - prefix.length);

    if (rest.length <= available) {
      chunks.push(prefix + rest);
      break;
    }

    // Reserve closing fence overhead only when inside an open fence (if a new fence opens inside body, it is trimmed below).
    const reserve = openFence !== null ? closingFenceFor(openFence).length : 0;
    const maxBody = Math.max(1, available - reserve);

    let at = Math.min(rest.length, maxBody);
    const newline = rest.lastIndexOf('\n', at);
    if (newline > maxBody / 2) {
      at = newline;
    } else {
      const space = rest.lastIndexOf(' ', at);
      if (space > maxBody / 2) at = space;
    }

    let body = rest.slice(0, at);
    const nextFence = scanFenceState(body, openFence);
    if (nextFence !== null) {
      const close = closingFenceFor(nextFence);
      if (prefix.length + body.length + close.length > limit) {
        const trimBy = prefix.length + body.length + close.length - limit;
        if (at > trimBy) {
          at -= trimBy;
          body = rest.slice(0, at);
        }
      }
      const recomputedFence = scanFenceState(body, openFence);
      if (recomputedFence !== null) {
        chunks.push(prefix + body + closingFenceFor(recomputedFence));
        openFence = recomputedFence;
      } else {
        chunks.push(prefix + body);
        openFence = null;
      }
    } else {
      chunks.push(prefix + body);
      openFence = null;
    }

    rest = rest.slice(at).replace(/^[ \t]*\n?/, '');
  }

  return chunks;
}
