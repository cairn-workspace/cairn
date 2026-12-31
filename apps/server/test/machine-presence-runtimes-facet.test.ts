import { SSE_EVENT_TYPES } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import { markPresence } from '../src/machines/machine-presence.js';
import { bootServer, insertMachine } from './helpers.js';

describe('markPresence runtimes facet emission across OSes', () => {
  test('emits runtimes facet when capabilities.runtimes changes on Linux and Windows without Claude/Devin/Antigravity', () => {
    const s = bootServer();
    const linuxId = insertMachine(s, { name: 'ubuntu-runner' });
    const winId = insertMachine(s, { name: 'win11-runner' });
    const deps = {
      db: s.db,
      box: s.secretBox,
      hub: s.hub,
      machineHub: s.machineHub,
      user: s.user,
      reposDir: s.reposDir,
      attachmentsDir: s.attachmentsDir,
      skillsDir: s.skillsDir,
    };

    const events: Array<{ type?: string; machineId?: string; facets?: string[] }> = [];
    let seq = 0;
    const unsub = s.hub.subscribe(s.team.id, {
      nextSeq: () => ++seq,
      send: async (ev) => {
        events.push(ev as { type?: string; machineId?: string; facets?: string[] });
      },
    });

    try {
      markPresence(deps, linuxId, {
        capabilities: {
          mcpServers: [],
          skills: [],
          osPlatform: 'linux',
          osDistribution: 'ubuntu',
          osVersion: '24.04',
          runtimes: [],
        },
      });
      markPresence(deps, winId, {
        capabilities: {
          mcpServers: [],
          skills: [],
          osPlatform: 'win32',
          osVersion: '11',
          runtimes: [],
        },
      });
      events.length = 0;

      // Updating Linux runtimes must emit facets: ['runtimes'] for linuxId only.
      markPresence(deps, linuxId, {
        capabilities: {
          mcpServers: [],
          skills: [],
          osPlatform: 'linux',
          osDistribution: 'ubuntu',
          osVersion: '24.04',
          runtimes: [
            {
              runtime: 'codex',
              installState: 'available',
              version: '0.180.0',
              installable: true,
              authState: 'logged_in',
              probedAt: 1_798_700_000_000,
            },
          ],
        },
      });

      const linuxEvents = events.filter(
        (ev) => ev.type === SSE_EVENT_TYPES.machinePresence && ev.machineId === linuxId,
      );
      expect(linuxEvents.some((ev) => ev.facets?.includes('runtimes'))).toBe(true);
      expect(events.filter((ev) => ev.machineId === winId)).toEqual([]);

      events.length = 0;
      // Updating Windows runtime version emits facets: ['runtimes'] for winId only.
      markPresence(deps, winId, {
        capabilities: {
          mcpServers: [],
          skills: [],
          osPlatform: 'win32',
          osVersion: '11',
          runtimes: [
            {
              runtime: 'opencode',
              installState: 'available',
              version: '2.5.1',
              installable: true,
              authState: 'logged_in',
              probedAt: 1_798_700_000_100,
            },
          ],
        },
      });

      const winEvents = events.filter(
        (ev) => ev.type === SSE_EVENT_TYPES.machinePresence && ev.machineId === winId,
      );
      expect(winEvents.some((ev) => ev.facets?.includes('runtimes'))).toBe(true);
      expect(events.filter((ev) => ev.machineId === linuxId)).toEqual([]);
    } finally {
      unsub();
    }
  });
});
