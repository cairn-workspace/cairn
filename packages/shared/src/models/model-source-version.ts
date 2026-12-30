import semver from 'semver';

const LONG_CONTEXT_SUFFIX = /\[1m\]$/i;

export function compareManagedVersions(a: string, b: string): number {
  const pa = semver.parse(a) ?? semver.coerce(a);
  const pb = semver.parse(b) ?? semver.coerce(b);
  if (pa !== null && pb !== null) return semver.compare(pa, pb);
  return a.localeCompare(b, undefined, { numeric: true });
}

export function isNewerManagedVersion(
  candidate: string,
  current: string | null | undefined,
): boolean {
  if (current == null || current === '') return true;
  const pc = semver.parse(candidate) ?? semver.coerce(candidate);
  const pi = semver.parse(current) ?? semver.coerce(current);
  if (pc !== null && pi !== null) return semver.gt(pc, pi);
  return candidate !== current;
}

export const CLAUDE_CODE_MIN_CLI_VERSIONS: Readonly<Record<string, string>> = {
  'claude-opus-5-5': '2.1.280',
  'claude-sonnet-5-5': '2.1.284',
  'claude-haiku-5-5': '2.1.293',
  'claude-fable-5-2': '2.1.321',
  'claude-fable-5-1': '2.1.257',
  'claude-opus-5': '2.1.219',
  'claude-fable-5': '2.1.169',
  'claude-opus-4-8': '2.1.154',
  'claude-opus-4-7': '2.1.111',
};

export function claudeCodeUpdateRequired(
  modelId: string,
  cliVersion: string | null | undefined,
): { runtime: string; current: string; required: string } | null {
  const required = CLAUDE_CODE_MIN_CLI_VERSIONS[modelId.replace(LONG_CONTEXT_SUFFIX, '')];
  const current = semver.coerce(cliVersion ?? '')?.version;
  if (required === undefined || current === undefined || semver.gte(current, required)) return null;
  return { runtime: 'Claude Code', current, required };
}
