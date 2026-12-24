import { machineCapabilitiesSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { machine as machineTable } from '../src/db/schema.js';
import { oarWorkerDispatchOf } from '../src/routes/oar-streams.js';
import { buildCoordinatorMcpTools } from '../src/services/coordinator/oar-coordinator-mcp.js';
import { writeTopModels } from '../src/services/providers/top-models.js';
import { bootServer, insertMachine } from './helpers.js';

const disposables: Array<() => void> = [];
afterEach(() => {
  for (const dispose of disposables.splice(0)) dispose();
});

type AccountState = 'signed-in' | 'limited' | 'signed-out';

function setAccounts(
  s: ReturnType<typeof bootServer>,
  machineId: string,
  accounts: { claude: AccountState; codex: AccountState },
) {
  const limitedUntil = Date.now() + 20 * 60_000;
  const vendor = (state: AccountState) => ({
    activeAccountId: 'system',
    accounts: [
      {
        id: 'system',
        label: '系统默认',
        state,
        paused: false,
        ...(state === 'limited' ? { limitedUntil } : {}),
      },
    ],
  });
  const existing = s.db
    .select({ capabilities: machineTable.capabilities })
    .from(machineTable)
    .where(eq(machineTable.id, machineId))
    .get();
  s.db
    .update(machineTable)
    .set({
      claudeCodeReport: { installed: true, hostname: machineId, models: [] },
      capabilities: machineCapabilitiesSchema.parse({
        ...(existing?.capabilities ?? {}),
        accounts: { claude: vendor(accounts.claude), codex: vendor(accounts.codex) },
      }),
    })
    .where(eq(machineTable.id, machineId))
    .run();
}

function seed(accounts: { claude: AccountState; codex: AccountState }) {
  const s = bootServer({});
  disposables.push(() => s.dispose());
  const machineId = insertMachine(s, { name: 'tw-dev' });
  setAccounts(s, machineId, accounts);
  const release = s.machineHub.subscribeMachine(s.team.id, machineId, () => {});
  disposables.push(release);
  writeTopModels(s.db, s.team.id, [
    { provider: 'claude-code', modelId: 'claude-sonnet-4-6', thinkingLevel: null },
    { provider: 'codex', modelId: 'gpt-5.5', thinkingLevel: null },
  ]);
  return { s, machineId };
}

function dispatchTool(s: ReturnType<typeof bootServer>) {
  const tools = buildCoordinatorMcpTools({
    db: s.db,
    teamId: s.team.id,
    user: s.user,
    hub: s.hub,
    convHub: s.convHub,
    machineHub: s.machineHub,
    secretBox: s.secretBox,
    store: oarWorkerDispatchOf(s.ctx).store,
    sessionId: 'coord-s250',
    threadId: 'chief-s250',
    dataDir: s.dataDir,
    attachmentsDir: s.dataDir,
  });
  const tool = tools.find((t) => t.name === 'dispatch_task');
  if (tool === undefined) throw new Error('dispatch_task missing');
  return tool;
}

describe('s250 ④ dispatch_task tells the Coordinator about a top-model switch', () => {
  test('an unnamed task that moved to #2 carries the switch into the tool summary', async () => {
    const { s } = seed({ claude: 'limited', codex: 'signed-in' });
    const result = (await dispatchTool(s).invoke({ prompt: 'unnamed via coordinator' })) as {
      summary: string;
      modelFallback?: { from: string; to: string };
    };
    expect(result.modelFallback).toMatchObject({ from: 'claude-code/claude-sonnet-4-6' });
    expect(result.summary).toContain('claude-code/claude-sonnet-4-6 is rate limited');
  });

  test('a task that kept #1 has no switch in its summary', async () => {
    const { s } = seed({ claude: 'signed-in', codex: 'signed-in' });
    const result = (await dispatchTool(s).invoke({ prompt: 'unnamed, #1 free' })) as {
      summary: string;
      modelFallback?: unknown;
    };
    expect(result.modelFallback).toBeUndefined();
    expect(result.summary).not.toContain('next top model');
  });
});
