import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, test } from 'vitest';

const REPO_ROOT = fileURLToPath(new URL('../../..', import.meta.url));
const DAEMON_SRC = join(REPO_ROOT, 'apps/daemon/src');

describe('daemon inventory and machine bucket topology (#8186)', () => {
  test('ratchets/daemon.json is locked at 0 unplaced root files and 0 legacy dirs', () => {
    const ratchet = JSON.parse(
      readFileSync(join(REPO_ROOT, 'scripts/gates/architecture/ratchets/daemon.json'), 'utf8'),
    ) as { locked: boolean; unplacedRootFiles: string[]; legacyDirs: string[] };
    expect(ratchet.locked).toBe(true);
    expect(ratchet.unplacedRootFiles).toEqual([]);
    expect(ratchet.legacyDirs).toEqual([]);
  });

  test('inventory, machine, and workspace buckets contain their canonical modules', () => {
    const expected = [
      'inventory/capabilities/toggles.ts',
      'inventory/usage/outside-usage-process.ts',
      'inventory/sessions/local-session-index.ts',
      'inventory/doctor.ts',
      'inventory/memory-probe.ts',
      'inventory/mdns-discovery.ts',
      'machine/client.ts',
      'machine/credential.ts',
      'machine/enroll.ts',
      'machine/tools/service.ts',
      'machine/mobile/mobile-bridge.ts',
      'machine/pty/pty-session-manager.ts',
      'machine/transcribe/transcribe-service.ts',
      'machine/desktop-host/service.ts',
      'machine/supervisor.ts',
      'machine/version.ts',
      'workspace/port-allocator.ts',
      'engine/machine-oar-runner.ts',
      'engine/oar/runner-accounts.ts',
    ];
    for (const rel of expected) {
      expect(existsSync(join(DAEMON_SRC, rel)), rel).toBe(true);
    }
  });
});
