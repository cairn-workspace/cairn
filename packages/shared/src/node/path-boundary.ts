import { isAbsolute, relative, sep } from 'node:path';

export interface IsWithinRootOptions {
  /**
   * Whether `candidatePath` resolving to `rootPath` itself counts as within
   * root. Defaults to `true`. Pass `false` for strict descendant checks.
   */
  allowRoot?: boolean;
}

export function isWithinRoot(
  rootPath: string,
  candidatePath: string,
  options: IsWithinRootOptions = {},
): boolean {
  if (
    rootPath === '' ||
    candidatePath === '' ||
    rootPath.includes('\0') ||
    candidatePath.includes('\0')
  ) {
    return false;
  }
  const rel = relative(rootPath, candidatePath);
  if (rel === '') {
    return options.allowRoot ?? true;
  }
  return (
    rel !== '..' &&
    !rel.startsWith(`..${sep}`) &&
    !rel.startsWith('../') &&
    !rel.startsWith('..\\') &&
    !isAbsolute(rel)
  );
}
