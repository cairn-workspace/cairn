import { lstatSync, readFileSync, renameSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const LEGACY_WRAPPER = 'cairn';
const RUNNER_WRAPPER = 'cairn-runner';
const RUNNER_ENTRY_MARKER = '.cairn-runner/dist/cli.mjs';

export function migrateLegacyRunnerWrapper(userHome: string = homedir()): boolean {
  if (process.platform === 'win32') return false;
  const binDir = join(userHome, '.local', 'bin');
  try {
    const legacy = join(binDir, LEGACY_WRAPPER);
    const entry = lstatSync(legacy, { throwIfNoEntry: false });
    if (entry === undefined || !entry.isFile() || entry.isSymbolicLink()) return false;
    const content = readFileSync(legacy, 'utf8');
    if (!content.includes(RUNNER_ENTRY_MARKER)) return false;
    renameSync(legacy, join(binDir, RUNNER_WRAPPER));
    return true;
  } catch {
    return false;
  }
}
