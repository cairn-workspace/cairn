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
