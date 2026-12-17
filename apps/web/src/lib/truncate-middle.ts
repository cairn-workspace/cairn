const ELLIPSIS = '…';

function middleEllipsis(chars: string[], max: number): string {
  if (chars.length <= max) return chars.join('');
  const text = chars.join('');
  const dot = text.lastIndexOf('.');
  const ext = dot > 0 && text.length - dot <= 6 ? Array.from(text.slice(dot)) : [];
  const keep = Math.max(1, max - 1 - ext.length);
  const tail = Math.floor(keep / 3);
  const head = keep - tail;
  const stem = chars.slice(0, chars.length - ext.length);
  return [...stem.slice(0, head), ELLIPSIS, ...stem.slice(stem.length - tail), ...ext].join('');
}

export function splitFileExt(name: string): { stem: string; ext: string } {
  const dot = name.lastIndexOf('.');
  if (dot > 0 && name.length - dot <= 6) {
    return { stem: name.slice(0, dot), ext: name.slice(dot) };
  }
  return { stem: name, ext: '' };
}

export function truncateMiddle(text: string, max: number): string {
  const chars = Array.from(text);
  if (chars.length <= max) return text;
  const slash = text.lastIndexOf('/');
  if (slash > 0) {
    const dir = text.slice(0, slash);
    const leaf = text.slice(slash + 1);
    const leafChars = Array.from(leaf);
    if (leafChars.length > 0 && leafChars.length + 3 <= max) {
      const dirBudget = max - leafChars.length - 3;
      const parts = dir.split('/').filter(Boolean);
      const keptDirs: string[] = [];
      let used = 0;
      for (const part of parts) {
        const partLen = Array.from(part).length + (keptDirs.length > 0 ? 1 : 0);
        if (used + partLen > dirBudget) break;
        keptDirs.push(part);
        used += partLen;
      }
      if (keptDirs.length > 0) {
        return `${keptDirs.join('/')}/${ELLIPSIS}/${leaf}`;
      }
      if (dirBudget >= 4) {
        const firstDirHead = Array.from(parts[0] ?? dir)
          .slice(0, dirBudget)
          .join('');
        return `${firstDirHead}${ELLIPSIS}/${leaf}`;
      }
    }
  }
  return middleEllipsis(chars, max);
}

export function citationLabel(href: string): string {
  if (!URL.canParse(href)) return truncateMiddle(href, 40);
  const url = new URL(href);
  const host = url.hostname.replace(/^www\./, '');
  const parts = url.pathname.split('/').filter(Boolean);
  const last = parts.at(-1);
  if (last === undefined) return middleEllipsis(Array.from(host), 40);
  const prefix = `${host}/${parts.length > 1 ? `${ELLIPSIS}/` : ''}`;
  const label = `${prefix}${last}`;
  if (Array.from(label).length <= 40) return label;
  const lastBudget = 40 - Array.from(prefix).length;
  if (lastBudget >= 4) return `${prefix}${middleEllipsis(Array.from(last), lastBudget)}`;
  return middleEllipsis(Array.from(label), 40);
}
