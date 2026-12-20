import { newRecordId } from '../../lib/ids.js';

export function normalizeLocalSlug(raw: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40);
  return cleaned || `local-${newRecordId().slice(0, 8)}`;
}
