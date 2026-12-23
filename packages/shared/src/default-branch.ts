export const DEFAULT_GIT_BRANCH = 'main';

export function resolveDefaultBranch(
  ...candidates: readonly (string | null | undefined)[]
): string {
  for (const candidate of candidates) {
    const trimmed = candidate?.trim();
    if (trimmed) return trimmed;
  }
  return DEFAULT_GIT_BRANCH;
}
