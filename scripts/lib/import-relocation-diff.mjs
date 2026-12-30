const REL_SINGLE_IMPORT_EXPORT_RE =
  /^(\s*(?:import|export)\s+(?:type\s+)?[\s\S]+?\s+from\s+(['"]))(\.\.?\/[^'"]+)\2(;?\s*)$/;
const REL_MULTILINE_CLOSE_RE = /^(\s*\}\s*from\s+(['"]))(\.\.?\/[^'"]+)\2(;?\s*)$/;
const MULTILINE_OPEN_RE = /^(?:import|export)\s+(?:type\s+)?(?:[A-Za-z_$][\w$]*\s*,\s*)?\{$/;
const SPECIFIER_ITEM_RE = /^(?:type\s+)?[A-Za-z_$][\w$]*(?:\s+as\s+[A-Za-z_$][\w$]*)?,?$/;

function canonicalizeStatement(stmt) {
  return stmt
    .replace(/\s+/g, ' ')
    .replace(/\{\s+/g, '{ ')
    .replace(/,\s*\}/g, ' }')
    .replace(/\s+\}/g, ' }')
    .trim();
}

function normalizeRelativeImportLine(line) {
  const single = REL_SINGLE_IMPORT_EXPORT_RE.exec(line);
  if (single) {
    return canonicalizeStatement(`${single[1]}__REL_SPEC__${single[2]}${single[4]}`);
  }
  const close = REL_MULTILINE_CLOSE_RE.exec(line);
  if (close) {
    return canonicalizeStatement(`${close[1]}__REL_SPEC__${close[2]}${close[4]}`);
  }
  return null;
}

function parseRelativeImportStatements(lines) {
  const statements = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const single = normalizeRelativeImportLine(line);
    if (single !== null) {
      statements.push(single);
      continue;
    }
    const trimmed = line.trim();
    if (!MULTILINE_OPEN_RE.test(trimmed)) return null;
    const parts = [trimmed];
    let closed = false;
    for (let j = i + 1; j < lines.length; j += 1) {
      const inner = lines[j].trim();
      if (REL_MULTILINE_CLOSE_RE.test(lines[j])) {
        parts.push(inner);
        i = j;
        closed = true;
        break;
      }
      if (!SPECIFIER_ITEM_RE.test(inner)) return null;
      parts.push(inner);
    }
    if (!closed) return null;
    const joined = parts.join(' ');
    const normalized = normalizeRelativeImportLine(joined);
    if (normalized === null) return null;
    statements.push(normalized);
  }
  return statements;
}

/**
 * Returns true iff every added/removed line in a `git diff -U0` text is a
 * relative (`./` or `../`) import/export specifier relocation and the sorted
 * multisets of removed and added statements match identically after replacing
 * only the relative module specifier.
 */
export function isRelativeImportRelocationOnlyDiff(diffText) {
  const removedLines = [];
  const addedLines = [];
  for (const line of String(diffText ?? '').split(/\r?\n/)) {
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (!line.startsWith('+') && !line.startsWith('-')) continue;
    if (line.startsWith('-')) removedLines.push(line.slice(1));
    else addedLines.push(line.slice(1));
  }
  const removed = parseRelativeImportStatements(removedLines);
  const added = parseRelativeImportStatements(addedLines);
  if (!removed || !added || removed.length === 0 || removed.length !== added.length) return false;
  removed.sort();
  added.sort();
  for (let i = 0; i < removed.length; i += 1) {
    if (removed[i] !== added[i]) return false;
  }
  return true;
}
