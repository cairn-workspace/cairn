import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type {
  AvailableInstallation,
  ControlOutcome,
  RawEvent,
  Runtime,
  Session,
  SessionOptions,
} from '@cairn/oar-runtime';
import { afterEach, describe, expect, test } from 'vitest';
import { chief, chiefThread } from '../src/db/schema.js';
import { ensureCoordinatorWorkspace } from '../src/runtime/coordinator/coordinator-workspace.js';
import {
  checkCoordinatorNativeOpen,
  createCoordinatorRuntimeRegistry,
} from '../src/runtime/coordinator/oar-coordinator-runtime.js';
import { OarCoordinatorSupervisor } from '../src/runtime/coordinator/oar-coordinator-supervisor.js';
import { OarStreamStore } from '../src/runtime/oar/oar-stream-store.js';
import { bootServer } from './helpers.js';

const tempDirs: string[] = [];

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

function createRecordingRuntime(
  opened: SessionOptions[],
  harness: 'claude' | 'opencode' = 'claude',
): Runtime {
  const base = createCoordinatorRuntimeRegistry().get(harness);
  const installation: AvailableInstallation = {
    kind: 'available',
    via: 'executable',
    command: 'claude',
    version: '1.0.0-fake',
  };
  return {
    ...base,
    async installation() {
      return installation;
    },
    async session(_inst: AvailableInstallation, options: SessionOptions): Promise<Session> {
      opened.push(options);
      const observers = new Set<(record: RawEvent) => void>();
      const sid = `fake-iso-${opened.length}`;
      const accepted: ControlOutcome = Object.assign(Object.create(null), { kind: 'accepted' });
      const stub = {
        id: sid,
        rawEvents(observer: (record: RawEvent) => void) {
          observers.add(observer);
          return () => observers.delete(observer);
        },
        async prompt(): Promise<ControlOutcome> {
          const frame: RawEvent = {
            kind: 'frame',
            seq: 0,
            receivedAt: Date.now(),
            sessionId: sid,
            agentPath: [],
            body: {
              type: 'assistant',
              native: {},
              events: [
                { kind: 'text_delta', text: 'ok' },
                { kind: 'turn_ended', outcome: { kind: 'completed' } },
              ],
            },
          };
          for (const obs of observers) {
            obs(frame);
          }
          return accepted;
        },
        async dispose() {},
      };
      return Object.assign(Object.create(null), stub);
    },
  };
}

describe('Coordinator isolated cwd enforcement (#8469)', () => {
  test('forces empty isolated workspace cwd across runTurn, checkReadiness, and runOneShot', async () => {
    const fakeRepoDir = mkdtempSync(join(tmpdir(), 'cairn-8469-repo-'));
    tempDirs.push(fakeRepoDir);
    mkdirSync(join(fakeRepoDir, '.git'));
    writeFileSync(join(fakeRepoDir, 'fixture.json'), '{"tag":"vitest-integration"}');

    const s = bootServer({ authToken: 'coord-cwd-isolation-test' });
    const now = Date.now();
    s.db
      .insert(chief)
      .values({
        id: 'chief-iso',
        userId: s.user.id,
        teamId: s.team.id,
        watches: [],
        wakes: [],
        createdAt: now,
      })
      .onConflictDoNothing()
      .run();
    s.db
      .insert(chiefThread)
      .values({
        id: 'chief-thread-iso-1',
        chiefId: 'chief-iso',
        userId: s.user.id,
        teamId: s.team.id,
        projectId: null,
        title: 'Isolation Test',
        createdAt: now,
        updatedAt: now,
        sessionRuntime: 'claude',
        sessionId: 'sess-iso-1',
        sessionOpenedAt: now,
      })
      .run();

    const opened: SessionOptions[] = [];
    const streamsDir = join(s.dataDir, 'streams');
    const store = new OarStreamStore({ db: s.db, streamsDir });
    const supervisor = new OarCoordinatorSupervisor({
      box: s.secretBox,
      db: s.db,
      store,
      streamsDir,
      attachmentsDir: s.attachmentsDir,
      machineHub: s.machineHub,
      registry: createCoordinatorRuntimeRegistry({
        overrides: { claude: createRecordingRuntime(opened) },
      }),
      defaultRuntime: 'claude',
      defaultCwd: fakeRepoDir,
    });

    try {
      await supervisor.runTurn({
        teamId: s.team.id,
        threadId: 'chief-thread-iso-1',
        kind: 'user',
        prompt: 'hello',
        cwd: fakeRepoDir,
      });

      const turnCwd = opened[0]?.cwd;
      const expectedTurnCwd = ensureCoordinatorWorkspace(streamsDir, 'chief-thread-iso-1');
      expect(turnCwd).toBe(expectedTurnCwd);
      expect(turnCwd).not.toBe(fakeRepoDir);
      expect(turnCwd).not.toBe(process.cwd());
      expect(readdirSync(turnCwd as string)).toEqual([]);

      await supervisor.checkReadiness({
        teamId: s.team.id,
        runtime: 'claude',
        provider: 'anthropic',
        model: 'claude-sonnet-4-5',
      });
      const readinessCwd = opened[1]?.cwd;
      expect(readinessCwd).toBe(ensureCoordinatorWorkspace(streamsDir, 'readiness'));
      expect(readinessCwd).not.toBe(fakeRepoDir);

      await supervisor.runOneShot({
        teamId: s.team.id,
        runtime: 'claude',
        purpose: 'btw',
        provider: 'anthropic',
        modelId: 'claude-sonnet-4-5',
        thinkingLevel: 'low',
        prompt: 'reply ok',
      });
      const oneshotCwd = opened[2]?.cwd;
      expect(oneshotCwd).toBe(ensureCoordinatorWorkspace(streamsDir, 'oneshot'));
      expect(oneshotCwd).not.toBe(process.cwd());
      expect(oneshotCwd).not.toBe(fakeRepoDir);
    } finally {
      await supervisor.disposeAll();
      s.dispose();
    }
  });

  test.each([undefined, 'coordinator', 'side_chat', 'oneshot'] as const)(
    'a session opened as %s may not write files or run commands',
    async (role) => {
      const opened: SessionOptions[] = [];
      const cwd = mkdtempSync(join(tmpdir(), 'cairn-role-open-'));
      tempDirs.push(cwd);
      await checkCoordinatorNativeOpen({
        runtime: 'opencode',
        ...(role !== undefined ? { role } : {}),
        registry: createCoordinatorRuntimeRegistry({
          overrides: { opencode: createRecordingRuntime(opened, 'opencode') },
        }),
        cwd,
        mcpServers: [{ name: 'cairn', command: '/bin/cairn-tools' }],
      });

      const config = JSON.parse(String(opened[0]?.env?.OPENCODE_CONFIG_CONTENT ?? '{}'));
      expect(config.permission).toMatchObject({ edit: 'deny', bash: 'deny' });
      expect((opened[0]?.mcpServers ?? []).map((server) => server.name)).toEqual(
        role === 'oneshot' ? [] : ['cairn'],
      );
    },
  );
});
