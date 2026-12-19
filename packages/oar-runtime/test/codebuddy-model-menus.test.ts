import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codebuddyRuntime } from '@botiverse/oar/runtimes/codebuddy';
import { afterEach, describe, expect, it } from 'vitest';

const FIXTURE = join(import.meta.dirname, 'fixtures', 'codebuddy-model-menus-agent.mjs');
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

describe('CodeBuddy model listing', () => {
  it("reports every model's own thought-level menu, not only the current model's, and leaves the selection as it found it", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-cb-menus-'));
    tempDirs.push(dir);
    const bin = join(dir, 'codebuddy');
    writeFileSync(
      bin,
      `#!/bin/sh\nif [ "$1" = "--help" ]; then echo "Usage: codebuddy [options]"; echo "CodeBuddy Code"; exit 0; fi\nif [ "$1" = "--version" ]; then echo "2.190.0 (CodeBuddy Code)"; exit 0; fi\nexec node ${JSON.stringify(FIXTURE)} "$@"\n`,
    );
    chmodSync(bin, 0o755);
    const calls = join(dir, 'calls.jsonl');
    const env = {
      ...process.env,
      OAR_CODEBUDDY_BIN: bin,
      FAKE_CODEBUDDY_CALLS_FILE: calls,
    } as Record<string, string>;
    const installation = await codebuddyRuntime.installation?.({ env });
    if (installation?.kind !== 'available') {
      throw new Error(`fake codebuddy not available: ${JSON.stringify(installation)}`);
    }

    const listed = await codebuddyRuntime.listModels?.(installation, { cwd: dir, env });

    expect(listed?.kind).toBe('ok');
    const menus = Object.fromEntries(
      (listed?.kind === 'ok' ? listed.models : []).map((model) => [
        model.id,
        model.effortLevels ?? null,
      ]),
    );
    expect(menus).toEqual({
      hy4flash: ['high'],
      'glm-5.4': ['low', 'high', 'max'],
      'step-5': ['low', 'medium', 'high'],
      'switch-only': null,
    });
    const sets = readFileSync(calls, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as { configId?: string; value?: string })
      .filter((params) => params.configId !== undefined);
    expect(sets.at(-2)).toMatchObject({ configId: 'model', value: 'hy4flash' });
    expect(sets.at(-1)).toMatchObject({ configId: 'thought_level', value: 'enabled' });
  }, 40_000);
});
