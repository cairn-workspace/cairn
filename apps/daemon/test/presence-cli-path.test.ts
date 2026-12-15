import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createOarPresenceCapabilitiesCollector } from '../src/runtime/oar/presence-capabilities.js';

const originalPath = process.env.PATH;

afterEach(() => {
  if (originalPath === undefined) delete process.env.PATH;
  else process.env.PATH = originalPath;
});

describe('presence capabilities CLI path augmentation', () => {
  it('augments minimal launchd/systemd PATH before probing runtimes', async () => {
    process.env.PATH = '/usr/bin:/bin';
    let observedPath = '';
    const notFoundRuntime = {
      installation: async () => {
        observedPath = process.env.PATH ?? '';
        return { kind: 'not_found' as const };
      },
    };
    const collector = createOarPresenceCapabilitiesCollector({
      antigravity: notFoundRuntime as never,
      codex: notFoundRuntime as never,
      devin: notFoundRuntime as never,
    });

    await collector;
    const dirs = observedPath.split(delimiter);
    expect(dirs).toContain(join(homedir(), '.local', 'bin'));
    expect(dirs).toContain('/opt/homebrew/bin');
    expect(dirs).toContain('/home/linuxbrew/.linuxbrew/bin');
  });
});
