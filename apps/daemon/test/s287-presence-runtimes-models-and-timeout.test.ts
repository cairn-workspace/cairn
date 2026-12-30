import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { OarRuntimeInventoryEntry } from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import { createOarPresenceCapabilitiesCollector } from '../src/runtime/oar/presence-capabilities.js';
import type { SessionlessRuntime } from '../src/runtime/oar/sessionless.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

describe('s287 presence capabilities runtimes probe budget, async notification, and model probing', () => {
  it('allows multi-stage probeRuntimes beyond single-stage probeTimeoutMs and fires onRuntimesUpdate', async () => {
    const absent: SessionlessRuntime = {
      id: 'stub-absent',
      installation: async () => ({ kind: 'not_found', checked: [] }),
    };

    const sampleRuntimes: OarRuntimeInventoryEntry[] = [
      {
        runtime: 'codebuddy',
        installState: 'available',
        version: '2.190.0',
        installable: true,
        authState: 'logged_in',
        models: [{ id: 'hy4flash-free', name: 'Hy4 flash' }],
        probedAt: 1000,
      },
    ];

    let notified = 0;
    const collector = createOarPresenceCapabilitiesCollector({
      antigravity: absent,
      codex: absent,
      devin: absent,
      probeTimeoutMs: 60,
      probeRuntimes: async () => {
        await new Promise((resolveDelay) => setTimeout(resolveDelay, 110));
        return sampleRuntimes;
      },
      onRuntimesUpdate: () => {
        notified += 1;
      },
    });

    await collector();
    await new Promise((resolveDelay) => setTimeout(resolveDelay, 160));
    const after = await collector();

    expect(after.runtimes).toHaveLength(1);
    expect(after.runtimes?.[0]?.runtime).toBe('codebuddy');
    expect(after.runtimes?.[0]?.models?.map((m) => m.id)).toContain('hy4flash-free');
    expect(notified).toBeGreaterThanOrEqual(1);
  });

  it('daemon CLI probes all managed OAR runtimes with includeModels: true', () => {
    const cliSource = readFileSync(
      resolve(__dirname, '../src/machine/cli-foreground-options.ts'),
      'utf8',
    );
    const probeCallMatch = cliSource.match(/probeAllManagedRuntimes\(\{[\s\S]*?\}\)/u);
    expect(probeCallMatch).not.toBeNull();
    expect(probeCallMatch?.[0]).toContain('includeModels: true');
  });
});
