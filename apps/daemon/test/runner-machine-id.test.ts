import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { REMOTE_RUNNER_SUBDIR } from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import {
  enrolledMachineId,
  resolveDesktopHostMachineId,
} from '../src/machine/desktop-host/runner-machine-id.js';

describe('runner-machine-id', () => {
  it('returns null when origin is null or machine.json is missing/invalid', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-machine-id-'));
    try {
      expect(resolveDesktopHostMachineId(null, 123, dir)).toBeNull();
      expect(resolveDesktopHostMachineId('http://127.0.0.1:8787', 123, dir)).toBeNull();
      writeFileSync(join(dir, 'machine.json'), JSON.stringify({ machineId: 42 }), 'utf8');
      expect(enrolledMachineId(dir)).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads machineId from appDataDir for local host and REMOTE_RUNNER_SUBDIR for remote host', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-machine-id-'));
    try {
      writeFileSync(join(dir, 'machine.json'), JSON.stringify({ machineId: 'm-local' }), 'utf8');
      const remoteDir = join(dir, REMOTE_RUNNER_SUBDIR);
      mkdirSync(remoteDir, { recursive: true });
      writeFileSync(
        join(remoteDir, 'machine.json'),
        JSON.stringify({ machineId: 'm-remote' }),
        'utf8',
      );
      expect(resolveDesktopHostMachineId('http://127.0.0.1:8787', 999, dir)).toBe('m-local');
      expect(resolveDesktopHostMachineId('https://host.example', null, dir)).toBe('m-remote');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
