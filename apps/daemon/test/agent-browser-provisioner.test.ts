import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import {
  createAgentBrowserProvisioner,
  shouldAutoInstallAgentBrowser,
} from '../src/backend/agent-browser-provisioner.js';
import type { ManagedRuntime } from '../src/backend/managed-runtime.js';

describe('agent-browser-provisioner standalone lifecycle', () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });

  test('resolves ready once managed browser and chrome binaries exist', () => {
    const root = mkdtempSync(join(tmpdir(), 'cairn-browser-prov-'));
    dirs.push(root);
    const browserBin = join(root, 'agent-browser');
    const chromeBin = join(root, 'chrome');
    writeFileSync(browserBin, '#!/bin/sh\n');
    writeFileSync(chromeBin, '#!/bin/sh\n');
    const profilesRoot = join(root, 'profiles');
    mkdirSync(profilesRoot, { recursive: true });

    const stubRuntime = (binPath: string): ManagedRuntime => {
      const install = {
        version: '1.0.0',
        command: binPath,
        args: [],
        binPath,
        versionDir: root,
        source: 'managed' as const,
      };
      const status = { phase: 'idle' as const, version: '1.0.0' };
      return {
        current: () => install,
        acquire: () => ({ ...install, release: () => {} }),
        ensure: async () => install,
        update: async () => install,
        checkForUpdate: async () => status,
        autoUpdate: async () => status,
        status: () => status,
        lastError: () => null,
      };
    };

    const provisioner = createAgentBrowserProvisioner({
      profilesRoot,
      cairnHome: root,
      autoInstall: false,
      browserManaged: stubRuntime(browserBin),
      chromeManaged: stubRuntime(chromeBin),
      systemChromePath: null,
    });

    expect(provisioner.resolve()).toEqual({
      install: { binary: browserBin, chrome: chromeBin, profilesRoot },
      unavailableReason: null,
    });
    expect(shouldAutoInstallAgentBrowser({ hasCustomResolver: true })).toBe(false);
  });
});
