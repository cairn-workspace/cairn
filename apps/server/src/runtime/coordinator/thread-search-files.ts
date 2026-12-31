const FILE_KEYS: readonly string[] = [
  'path',
  'file',
  'filePath',
  'file_path',
  'targetFile',
  'target_file',
  'relPath',
];
const FILE_ARRAY_KEYS: readonly string[] = ['paths', 'files', 'filePaths'];

export function normalizeFilePath(raw: string): string | null {
  let cleaned = raw.trim().replaceAll('\\', '/');
  while (cleaned.startsWith('./')) cleaned = cleaned.slice(2);
  if (
    cleaned === '' ||
    cleaned.length > 300 ||
    cleaned.includes('://') ||
    cleaned.startsWith('/') ||
    cleaned.includes('..') ||
    /\s/.test(cleaned)
  ) {
    return null;
  }
  if (!cleaned.includes('/') && !cleaned.includes('.')) return null;
  return cleaned;
}

export function basenameOf(filePath: string): string {
  const idx = filePath.lastIndexOf('/');
  return idx >= 0 ? filePath.slice(idx + 1) : filePath;
}

export function collectToolFilePaths(value: unknown, out: Set<string>, depth = 0): void {
  if (depth > 4 || value === null || value === undefined) return;
  if (Array.isArray(value)) {
    for (const item of value) collectToolFilePaths(item, out, depth + 1);
    return;
  }
  if (typeof value !== 'object') return;
  for (const [key, entry] of Object.entries(value)) {
    if (FILE_KEYS.includes(key) && typeof entry === 'string') {
      const norm = normalizeFilePath(entry);
      if (norm !== null) out.add(norm);
    } else if (FILE_ARRAY_KEYS.includes(key) && Array.isArray(entry)) {
      for (const item of entry) {
        if (typeof item === 'string') {
          const norm = normalizeFilePath(item);
          if (norm !== null) out.add(norm);
        }
      }
    } else if (typeof entry === 'object' && entry !== null) {
      collectToolFilePaths(entry, out, depth + 1);
    }
  }
}
