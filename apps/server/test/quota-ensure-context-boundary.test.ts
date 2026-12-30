import { readFileSync } from 'node:fs';
import {
  type MachineAccountEntry,
  type MachineCapabilities,
  type MachineStreamEvent,
  RUNNER_PROTOCOL_VERSION,
} from '@cairn/shared';
import { afterEach, describe, expect, it } from 'vitest';
import {
  ensureFreshAntigravityQuota,
  type QuotaEnsureContext,
  schedulePreParkAntigravityQuotaProbe,
} from '../src/services/machines/machine-account-quota-ensure-fresh.js';
import { bootServer, insertMachine } from './helpers.js';

const disposables: Array<() => void> = [];

afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

function staticImportSpecifiers(source: string): string[] {
  const specifiers: string[] = [];
  const re = /\bimport\s+(?:type\s+)?[\s\S]*?from\s+['"]([^'"]+)['"]/g;
  for (const match of source.matchAll(re)) {
    const spec = match[1];
    if (spec !== undefined) specifiers.push(spec);
  }
  return specifiers;
}

describe('quota ensure-fresh context boundary', () => {
  it('never imports context.ts (even import type) in machine-account-quota-ensure-fresh.ts', () => {
    const source = readFileSync(
      new URL('../src/services/machines/machine-account-quota-ensure-fresh.ts', import.meta.url),
      'utf8',
    );
    const contextEdges = staticImportSpecifiers(source).filter((spec) =>
      /(^|\/)context(\.js|\.ts)?$/.test(spec),
    );
    expect(
      contextEdges,
      `quota ensure-fresh must depend only on narrow injected db/machineHub types, found context imports: ${contextEdges.join(', ')}`,
    ).toEqual([]);
  });

  it('runs ensure-fresh and pre-park probe on a minimal { db, machineHub } context without AppContext', () => {
    const s = bootServer();
    disposables.push(() => s.dispose());
    const entry: MachineAccountEntry = {
      id: 'acc-1',
      label: 'acc-1',
      state: 'limited',
      paused: false,
      usage: {
        updatedAt: 1,
        windows: [
          {
            id: 'w-5h',
            name: '5h',
            usedPercent: 100,
            resetsAt: new Date(Date.now() - 60_000).toISOString(),
          },
        ],
      },
    };
    const caps = {
      mcpServers: [],
      skills: [],
      runnerProtocolVersion: RUNNER_PROTOCOL_VERSION,
      accounts: {
        antigravity: {
          activeAccountId: 'acc-1',
          accounts: [entry],
        },
      },
    } as MachineCapabilities;
    const machineId = insertMachine(s, { name: 'narrow-ctx', capabilities: caps });
    const sentFrames: Array<{ machineId: string; ev: MachineStreamEvent }> = [];

    // Narrow structural context: ONLY db and a 2-method machineHub literal, zero AppContext fields.
    const narrowContext: QuotaEnsureContext = {
      db: s.db,
      machineHub: {
        isConnected: (id: string): boolean => id === machineId,
        sendToMachine: (id: string, ev: MachineStreamEvent): boolean => {
          sentFrames.push({ machineId: id, ev });
          return true;
        },
      },
    };

    const fresh = ensureFreshAntigravityQuota(narrowContext, {
      teamId: s.team.id,
      machineIds: [machineId],
      trigger: 'panel_open',
    });
    expect(fresh.dispatched).toBe(1);
    expect(fresh.machineIds).toEqual([machineId]);
    expect(sentFrames).toHaveLength(1);

    const probe = schedulePreParkAntigravityQuotaProbe(narrowContext, {
      teamId: s.team.id,
      model: 'gemini-2.5-pro',
      now: Date.now(),
    });
    expect(probe).toMatchObject({ dispatched: true, machineId, accountId: 'acc-1' });
    expect(sentFrames).toHaveLength(2);
  });
});
