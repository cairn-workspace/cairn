import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { RunnerAccountsManager } from '../src/runtime/oar/runner-accounts.js';

const temps: string[] = [];
afterEach(() => {
  for (const dir of temps.splice(0)) rmSync(dir, { recursive: true, force: true });
});

it('a manager under test with a fake vendor home never reads outside its temp dirs', async () => {
  const home = mkdtempSync(join(tmpdir(), 'isolation-cairn-home-'));
  temps.push(home);

  const mgr = new RunnerAccountsManager({ home });
  await mgr.snapshot();

  expect(homedir().startsWith(tmpdir())).toBe(true);
  for (const key of ['HOME', 'USERPROFILE', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'CODEX_HOME']) {
    const value = process.env[key];
    if (value !== undefined) expect(value.startsWith(tmpdir())).toBe(true);
  }
});
