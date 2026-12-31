export const WINDOWS_11_FIRST_BUILD = 22_000;

export function parseWindowsMajorVersion(rawVersion: string): '10' | '11' | undefined {
  const parts = rawVersion.trim().split('.');
  const majorRaw = parts[0];
  const buildRaw = parts[2];
  if (majorRaw === undefined || majorRaw === '' || buildRaw === undefined || buildRaw === '') {
    return undefined;
  }
  const major = Number(majorRaw);
  const build = Number(buildRaw);
  if (major !== 10 || !Number.isFinite(build) || build < 0) return undefined;
  return build >= WINDOWS_11_FIRST_BUILD ? '11' : '10';
}

export function normalizeOsVersion(os: string, rawVersion: string): string {
  const trimmed = rawVersion.trim();
  if (trimmed === '' || trimmed === '0.0') return '';
  const lower = os.trim().toLowerCase();
  if (lower === 'windows' || lower === 'win32') {
    return parseWindowsMajorVersion(trimmed) ?? trimmed;
  }
  return trimmed;
}
