import { join } from 'node:path';
import {
  type AvailableInstallation,
  OAR_HARNESS_RUNTIME_IDS,
  type Runtime,
  type SessionOptions,
  UnsupportedOptionError,
} from '@cairn/oar-runtime';
import { OAR_MANAGED_HARNESSES } from '@cairn/shared';
import { afterEach, describe, expect, test } from 'vitest';
import {
  createCoordinatorLifecycleStore,
  createCoordinatorRuntimeRegistry,
  openCoordinatorOarSession,
} from '../src/services/coordinator/oar-coordinator-runtime.js';
import { OarStreamStore } from '../src/services/oar/oar-stream-store.js';
import { bootServer } from './helpers.js';

const disposables: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const dispose of disposables.splice(0)) await dispose();
});

function fakeRuntime(opts: {
  readonly id: string;
  readonly manualCompaction?: Runtime['manualCompaction'];
  readonly refuse?: readonly string[];
  readonly native?: boolean;
}): { runtime: Runtime; compacts: () => number } {
  let compacts = 0;
  const runtime = {
    id: opts.id,
    ...(opts.manualCompaction !== undefined ? { manualCompaction: opts.manualCompaction } : {}),
    async installation() {
      return { kind: 'available', via: 'executable', command: '/bin/fake', version: '1.0.0' };
    },
    async session(_installation: AvailableInstallation, options: SessionOptions) {
      for (const option of opts.refuse ?? []) {
        if (option in options) throw new UnsupportedOptionError(option as never, `no ${option}`);
      }
      return {
        id: 'native-s250-runtime',
        rawEvents: () => () => {},
        async prompt() {
          return { kind: 'accepted' };
        },
        async deliver() {
          return { landed: 'queued', inputId: 'x', result: { kind: 'accepted' } };
        },
        ...(opts.native === true
          ? {
              async steer() {
                return { kind: 'accepted' };
              },
              async compact() {
                compacts += 1;
                return { kind: 'completed' };
              },
            }
          : {}),
        async abort() {
          return { kind: 'accepted' };
        },
        async dispose() {},
      };
    },
  } as unknown as Runtime;
  return { runtime, compacts: () => compacts };
}

async function open(runtime: Runtime, runtimeId: 'pi' | 'devin', appendSystemPrompt?: string) {
  const s = bootServer({});
  disposables.push(() => s.dispose());
  const streamsDir = join(s.dataDir, 'streams');
  const store = new OarStreamStore({ db: s.db, streamsDir });
  const created = await store.createSessionIfAbsent({
    teamId: s.team.id,
    kind: 'coordinator',
    runtime: runtimeId,
    dispatchClientMessageId: `thread-${runtimeId}`,
  });
  const live = await openCoordinatorOarSession({
    sessionId: created.session.id,
    runtime: runtimeId,
    registry: createCoordinatorRuntimeRegistry({ overrides: { [runtimeId]: runtime } }),
    store,
    lifecycleStore: createCoordinatorLifecycleStore({ db: s.db, streamsDir }),
    cwd: s.dataDir,
    ...(appendSystemPrompt !== undefined ? { appendSystemPrompt } : {}),
  });
  disposables.push(() => live.dispose());
  return live;
}

describe('s250 (a) the Coordinator opens every OAR harness the Worker opens', () => {
  test('the Coordinator registry lists the same 24 managed harnesses plus acp', () => {
    const registry = createCoordinatorRuntimeRegistry();
    expect(registry.list()).toEqual([...OAR_HARNESS_RUNTIME_IDS, 'acp']);
    expect(
      registry
        .list()
        .filter((id) => id !== 'acp')
        .sort(),
    ).toEqual(OAR_MANAGED_HARNESSES.map((h) => h.id).sort());
    for (const id of ['cursor', 'kimi', 'opencode', 'qwen', 'grok', 'factory'] as const) {
      expect(registry.has(id)).toBe(true);
      expect(registry.get(id).id).toBe(id);
    }
    expect(registry.has('acp')).toBe(true);
    expect(registry.get('acp').id).toBe('acp');
    expect(registry.get('pi').id).toBe('pi');
  });

  test('a per-harness override replaces only that harness', () => {
    const kimi = fakeRuntime({ id: 'kimi' }).runtime;
    const registry = createCoordinatorRuntimeRegistry({ overrides: { kimi } });
    expect(registry.get('kimi')).toBe(kimi);
    expect(registry.get('qwen').id).toBe('qwen');
  });
});

describe('s250 the live Coordinator session carries its harness snapshot', () => {
  test('a harness with native steer routes compaction through handoff while keeping session.compact pass-through', async () => {
    const fake = fakeRuntime({
      id: 'pi',
      native: true,
      manualCompaction: { kind: 'supported', activeTurn: 'reject' },
    });
    const live = await open(fake.runtime, 'pi', 'SYSTEM');
    expect(live.harness.droppedOptions).toEqual([]);
    expect(live.harness.compaction).toEqual({ route: 'handoff', reason: 'shadow_compaction' });
    const modes = Object.fromEntries(live.harness.degradations.map((d) => [d.control, d.mode]));
    expect(modes).toMatchObject({
      steer: 'native',
      compaction: 'handoff',
      system_prompt: 'native',
    });
    expect(live.compact).toBeDefined();
    await live.compact?.();
    expect(fake.compacts()).toBe(1);
  });

  test('refused options and missing methods are named, never hidden', async () => {
    const fake = fakeRuntime({
      id: 'devin',
      refuse: ['appendSystemPrompt', 'nativeMemoryDefault'],
      manualCompaction: { kind: 'unsupported', reason: 'none' },
    });
    const live = await open(fake.runtime, 'devin', 'SYSTEM');
    expect([...live.harness.droppedOptions].sort()).toEqual([
      'appendSystemPrompt',
      'nativeMemoryDefault',
    ]);
    expect(live.harness.compaction).toMatchObject({ route: 'handoff' });
    const modes = Object.fromEntries(live.harness.degradations.map((d) => [d.control, d.mode]));
    expect(modes).toMatchObject({
      steer: 'queued_turn',
      compaction: 'handoff',
      system_prompt: 'inline_first_turn',
    });
    expect(live.compact).toBeUndefined();
  });
});
