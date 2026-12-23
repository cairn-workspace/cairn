import { type Dirent, existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { READONLY_EXPORT_MARKER } from '@cairn/shared';
import { repositoryCacheRefPrefix } from '@cairn/shared/repo-cache';
import { gitPrim } from '../git.js';
import { hasGitEntry } from '../workspace/paths.js';

async function hasVerifiedRefs(cache: string, prefix: string): Promise<boolean> {
  return gitPrim.hasRefsUnderPrefix(cache, prefix, 15_000);
}

function resolveRepoMetadataDir(dir: string): string {
  const gitDir = join(dir, '.git');
  return existsSync(gitDir) ? gitDir : dir;
}

function isValidRepoMetadataDir(metadata: string): boolean {
  return (
    realpathSync(metadata) === metadata &&
    lstatSync(metadata).isDirectory() &&
    existsSync(join(metadata, 'HEAD')) &&
    existsSync(join(metadata, 'objects'))
  );
}

export async function backfillRepositoryCaches(
  root: string,
  log: (message: string) => void,
): Promise<void> {
  if (!existsSync(root)) return;
  let base: string;
  let entries: Dirent[];
  try {
    base = realpathSync(root);
    entries = readdirSync(base, { withFileTypes: true });
  } catch {
    log('Repository cache backfill could not scan the workspace root; check directory permissions');
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^[A-Za-z0-9_-]+$/.test(entry.name)) continue;
    const project = join(base, entry.name);
    if (hasGitEntry(project) || existsSync(join(project, READONLY_EXPORT_MARKER))) continue;
    const cache = join(project, 'repo');
    try {
      if (!existsSync(cache) || realpathSync(cache) !== cache) continue;
      const metadata = resolveRepoMetadataDir(cache);
      if (!isValidRepoMetadataDir(metadata)) continue;
      const common = await gitPrim.commonGitDir(cache);
      if (common === null || realpathSync(common) !== metadata) continue;
      const origin = await gitPrim.originConfigUrl(cache);
      if (origin === null) continue;
      const prefix = repositoryCacheRefPrefix(origin);
      if (await hasVerifiedRefs(cache, prefix)) continue;
      await gitPrim.fetch(cache, null, { origin, timeoutMs: 30_000 });
      if ((await gitPrim.originConfigUrl(cache)) !== origin) {
        log(`Repository cache ${entry.name} changed origin during backfill; verification deferred`);
        continue;
      }
      if (!(await hasVerifiedRefs(cache, prefix))) {
        log(`Repository cache ${entry.name} has no fetched refs; verification remains pending`);
        continue;
      }
      log(`Repository cache ${entry.name} provenance backfill completed`);
    } catch {
      log(
        `Repository cache ${entry.name} verification failed; check repository access and restart the daemon or prepare the project again`,
      );
    }
  }
}
