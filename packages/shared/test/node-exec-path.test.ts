import { describe, expect, it } from 'vitest';
import { nodeExecPath } from '../src/node/node-exec-path.js';

const KEG = '/opt/homebrew/Cellar/node/26.15.0/bin/node';

describe('nodeExecPath', () => {
  it('prefers the absolute path the service launched node with', () => {
    expect(
      nodeExecPath({ execPath: KEG, argv0: '/opt/homebrew/bin/node', exists: () => true }),
    ).toBe('/opt/homebrew/bin/node');
  });

  it('survives a Homebrew upgrade that deleted the versioned directory', () => {
    const stable = new Set(['/opt/homebrew/bin/node']);
    expect(nodeExecPath({ execPath: KEG, argv0: 'node', exists: (p) => stable.has(p) })).toBe(
      '/opt/homebrew/bin/node',
    );
  });

  it('maps a versioned formula keg to its opt link before the shared bin link', () => {
    const keg = '/usr/local/Cellar/node@22/22.4.0/bin/node';
    const links = new Set(['/usr/local/opt/node@22/bin/node', '/usr/local/bin/node']);
    expect(nodeExecPath({ execPath: keg, argv0: 'node', exists: (p) => links.has(p) })).toBe(
      '/usr/local/opt/node@22/bin/node',
    );
  });

  it('keeps the resolved execPath when no stable path exists or it is not a keg', () => {
    expect(nodeExecPath({ execPath: KEG, argv0: 'node', exists: () => false })).toBe(KEG);
    expect(
      nodeExecPath({
        execPath: '/usr/bin/node',
        argv0: 'node',
        exists: (p) => p === '/usr/bin/node',
      }),
    ).toBe('/usr/bin/node');
  });

  it('skips a launcher path that is gone and uses the resolved binary while it exists', () => {
    expect(
      nodeExecPath({
        execPath: '/usr/bin/node',
        argv0: '/old/launcher/node',
        exists: (p) => p === '/usr/bin/node',
      }),
    ).toBe('/usr/bin/node');
  });
});

describe.skipIf(process.platform === 'win32')('node binary removed after start', () => {
  it('a process started as bare `node` through a PATH symlink still spawns node after the symlink target is removed', async () => {
    const { execFileSync, spawnSync } = await import('node:child_process');
    const { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } =
      await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { dirname, join } = await import('node:path');
    const { fileURLToPath, pathToFileURL } = await import('node:url');
    const root = mkdtempSync(join(tmpdir(), 'cairn-node-gone-'));
    try {
      const keg = join(root, 'store', 'v1');
      const next = join(root, 'store', 'v2');
      const bin = join(root, 'bin');
      for (const dir of [keg, next, bin]) mkdirSync(dir, { recursive: true });
      copyFileSync(process.execPath, join(keg, 'node'));
      copyFileSync(process.execPath, join(next, 'node'));
      symlinkSync(join(keg, 'node'), join(bin, 'node'));
      const helper = pathToFileURL(
        join(dirname(fileURLToPath(import.meta.url)), '../src/node/node-exec-path.ts'),
      ).href;
      const script = join(root, 'probe.mjs');
      writeFileSync(
        script,
        `import { rmSync, unlinkSync, symlinkSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
const { nodeExecPath } = await import(${JSON.stringify(helper)});
rmSync(${JSON.stringify(keg)}, { recursive: true });
unlinkSync(${JSON.stringify(join(bin, 'node'))});
symlinkSync(${JSON.stringify(join(next, 'node'))}, ${JSON.stringify(join(bin, 'node'))});
const res = spawnSync(nodeExecPath(), ['--version'], { encoding: 'utf8' });
process.stdout.write(JSON.stringify({ error: res.error?.message ?? null, out: res.stdout.trim() }));
`,
      );
      const tsx = pathToFileURL(
        execFileSync(process.execPath, ['-p', "require.resolve('tsx')"], {
          cwd: dirname(fileURLToPath(import.meta.url)),
          encoding: 'utf8',
        }).trim(),
      ).href;
      const run = spawnSync('node', ['--import', tsx, script], {
        env: { ...process.env, PATH: bin },
        encoding: 'utf8',
      });
      expect(JSON.parse(run.stdout)).toEqual({ error: null, out: process.version });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
