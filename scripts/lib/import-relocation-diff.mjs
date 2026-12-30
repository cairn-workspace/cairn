const REL_SINGLE_IMPORT_EXPORT_RE =
  /^(\s*(?:import|export)\s+(?:type\s+)?[\s\S]+?\s+from\s+(['"]))(\.\.?\/[^'"]+)\2(;?\s*)$/;
const REL_MULTILINE_CLOSE_RE = /^(\s*\}\s*from\s+(['"]))(\.\.?\/[^'"]+)\2(;?\s*)$/;

function normalizeRelativeImportLine(line) {
  const single = REL_SINGLE_IMPORT_EXPORT_RE.exec(line);
  if (single) {
    return `${single[1].trimStart()}__REL_SPEC__${single[2]}${single[4].trimEnd()}`;
  }
  const close = REL_MULTILINE_CLOSE_RE.exec(line);
  if (close) {
    return `${close[1].trimStart()}__REL_SPEC__${close[2]}${close[4].trimEnd()}`;
  }
  return null;
}

/**
 * Returns true iff every added/removed line in a `git diff -U0` text is a
 * relative (`./` or `../`) import/export specifier relocation and the sorted
 * multisets of removed and added statements match identically after replacing
 * only the relative module specifier.
 */
export function isRelativeImportRelocationOnlyDiff(diffText) {
  const removed = [];
  const added = [];
  for (const line of String(diffText ?? '').split(/\r?\n/)) {
    if (line.startsWith('+++') || line.startsWith('---')) continue;
    if (!line.startsWith('+') && !line.startsWith('-')) continue;
    const normalized = normalizeRelativeImportLine(line.slice(1));
    if (normalized === null) return false;
    if (line.startsWith('-')) removed.push(normalized);
    else added.push(normalized);
  }
  if (removed.length === 0 || removed.length !== added.length) return false;
  removed.sort();
  added.sort();
  for (let i = 0; i < removed.length; i += 1) {
    if (removed[i] !== added[i]) return false;
  }
  return true;
}
