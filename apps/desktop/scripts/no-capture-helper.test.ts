import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const repo = join(root, '..', '..');
const helperScript = ['stage', 'capture', 'helper'].join('-');
const helperResource = ['capture', 'helper'].join('-');
const captureHelperEnv = ['CAIRN', 'CAPTURE', 'HELPER'].join('_');
const ownComputerEnv = ['CAIRN', 'OWN', 'COMPUTER'].join('_');

function read(path: string): string {
  return readFileSync(path, 'utf8');
}

describe('the retired screen capture helper', () => {
  test('has no packaging script, resource, workflow step, crate, or runner environment left', () => {
    const packageJson = JSON.parse(read(join(root, 'package.json'))) as {
      scripts?: Record<string, string>;
    };
    expect(packageJson.scripts?.[helperScript]).toBeUndefined();
    expect(read(join(root, 'electron-builder.yml'))).not.toContain(helperResource);
    expect(read(join(repo, '.github', 'workflows', 'desktop-release.yml'))).not.toContain(
      helperScript,
    );
    expect(existsSync(join(root, 'native', 'capture'))).toBe(false);
    const runner = read(join(root, 'src', 'runner.ts'));
    expect(runner).not.toContain(captureHelperEnv);
    expect(runner).not.toContain(ownComputerEnv);
  });
});
