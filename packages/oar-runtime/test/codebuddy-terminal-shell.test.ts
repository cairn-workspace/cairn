import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { codebuddyRuntime } from '@botiverse/oar/runtimes/codebuddy';
import { afterEach, describe, expect, it } from 'vitest';

const FIXTURE = join(import.meta.dirname, 'fixtures', 'terminal-command-line-agent.mjs');
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

async function waitFor(path: string): Promise<string> {
  const deadline = Date.now() + 20_000;
  while (!existsSync(path)) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${path}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return readFileSync(path, 'utf8');
}

describe('codebuddy tool shell', () => {
  it('runs the whole command line CodeBuddy sends in terminal/create through a shell', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-cb-terminal-'));
    tempDirs.push(dir);
    const bin = join(dir, 'codebuddy');
    writeFileSync(
      bin,
      `#!/bin/sh\nif [ "$1" = "--help" ]; then echo "Usage: codebuddy [options]"; echo "CodeBuddy Code"; exit 0; fi\nif [ "$1" = "--version" ]; then echo "2.190.0 (CodeBuddy Code)"; exit 0; fi\nexec node ${JSON.stringify(FIXTURE)} "$@"\n`,
    );
    chmodSync(bin, 0o755);
    const resultFile = join(dir, 'result.json');
    const env = {
      ...process.env,
      OAR_CODEBUDDY_BIN: bin,
      FAKE_TERMINAL_RESULT_FILE: resultFile,
      FAKE_TERMINAL_COMMAND_LINE: 'cd "$PWD" && echo first && echo second',
    } as Record<string, string>;

    const installation = await codebuddyRuntime.installation?.({ env });
    if (installation?.kind !== 'available') {
      throw new Error(`fake codebuddy not available: ${JSON.stringify(installation)}`);
    }
    const session = await codebuddyRuntime.session(installation, { cwd: dir, env });
    try {
      await session.prompt('run it');
      const result = JSON.parse(await waitFor(resultFile)) as {
        exit?: number;
        output?: string;
        error?: string;
      };
      expect(result.error).toBeUndefined();
      expect(result.exit).toBe(0);
      expect(result.output).toBe('first\nsecond\n');
    } finally {
      await session.dispose();
    }
  }, 40_000);
});
