import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAcpOarRuntime, createHomeAcpRuntime } from '@cairn/oar-runtime';
import { afterEach, describe, expect, it } from 'vitest';
import { stoppedChiefModel } from '../src/accounts/providers/model-pick.js';
import { chief, chiefThread, coordinatorInput, routingRule } from '../src/db/schema.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import { coordinatorTurnRow } from '../src/runtime/coordinator/coordinator-inputs.js';
import { createCoordinatorRuntimeRegistry } from '../src/runtime/coordinator/oar-coordinator-runtime.js';
import { detectMissingCoordinatorToolsReply } from '../src/runtime/coordinator/oar-coordinator-supervisor/missing-tools-guard.js';
import { OarCoordinatorSupervisor } from '../src/runtime/coordinator/oar-coordinator-supervisor.js';
import { settleCoordinatorTurn } from '../src/runtime/oar/agent-turn-kernel.js';
import { bootServer } from './helpers.js';

function makeFakeDoubao(dir: string): string {
  const p = join(dir, 'doubao-no-tools.mjs');
  writeFileSync(
    p,
    `#!/usr/bin/env node
import readline from "node:readline";
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
let seq = 0;
const send = (m) => process.stdout.write(JSON.stringify(m) + "\\n");
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true }, agentInfo: { name: "doubao", version: "2.43.1" } } });
  } else if (msg.method === "session/new") {
    send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "db-" + (++seq), models: { currentModelId: "person-deepseek-v4-1-flash-261017", availableModels: [{ id: "person-deepseek-v4-1-flash-261017", name: "DeepSeek" }] } } });
  } else if (msg.method === "session/prompt") {
    const t = (msg.params?.prompt || []).map((x) => x.text || "").join("\\n");
    let reply = "DOGFOOD_ACK_1";
    if (t.includes("CASE_FAKE_TODO_LINK")) reply = "已派发任务：[Check package.json](todo:)";
    else if (t.includes("CASE_NO_TOOL_ZH")) reply = "当前会话环境内没有可用的 \`dispatch_task\` 工具，无法创建任务。";
    else if (t.includes("CASE_NO_TOOL_EN")) reply = "I do not have a \`dispatch_task\` tool in this environment.";
    else if (t.includes("CASE_UNBACKED_DISPATCH")) reply = "已派发任务，正在由 worker 检查 package.json。";
    send({ jsonrpc: "2.0", method: "session/update", params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: reply } } } });
    send({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } });
  } else if (msg.id !== undefined) {
    send({ jsonrpc: "2.0", id: msg.id, result: {} });
  }
});
`,
    'utf8',
  );
  chmodSync(p, 0o755);
  return p;
}

describe('coordinator missing Cairn tools guard (#9190)', () => {
  const disposables: Array<() => void | Promise<void>> = [];
  afterEach(async () => {
    while (disposables.length > 0) await disposables.pop()?.();
  });

  it('detects missing tool disclosures, fabricated todo links, and unbacked dispatch claims without false positives', () => {
    expect(
      detectMissingCoordinatorToolsReply({
        assistantText: '当前会话环境内没有可用的 `dispatch_task` 工具',
        userPrompt: 'dispatch a task',
        invokedToolCount: 0,
      })?.kind,
    ).toBe('missing_tool_disclosure');
    expect(
      detectMissingCoordinatorToolsReply({
        assistantText: '已派发任务：[Check package.json](todo:)',
        userPrompt: 'dispatch a task',
        invokedToolCount: 0,
      })?.kind,
    ).toBe('fabricated_todo_link');
    expect(
      detectMissingCoordinatorToolsReply({
        assistantText: '已派发任务：[Check package.json](todo:fake-999)',
        userPrompt: 'dispatch a task',
        invokedToolCount: 0,
        existingTodoIds: new Set(['real-1']),
      })?.kind,
    ).toBe('fabricated_todo_link');
    expect(
      detectMissingCoordinatorToolsReply({
        assistantText: '任务 [Check package.json](todo:real-1) 正在运行中。',
        userPrompt: '检查一下之前那个任务',
        invokedToolCount: 0,
        existingTodoIds: new Set(['real-1']),
      }),
    ).toBeNull();
    expect(
      detectMissingCoordinatorToolsReply({
        assistantText: '已派发任务：[Check package.json](todo:)',
        userPrompt: 'dispatch a task',
        invokedToolCount: 1,
      }),
    ).toBeNull();
    expect(
      detectMissingCoordinatorToolsReply({
        assistantText: 'DOGFOOD_ACK_1',
        userPrompt: 'Reply with DOGFOOD_ACK_1',
        invokedToolCount: 0,
      }),
    ).toBeNull();
  });

  it('fails turn with model_unavailable and offers another model when Doubao has no Cairn tools', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-9190-'));
    disposables.push(() => rmSync(dir, { recursive: true, force: true }));
    const scriptPath = makeFakeDoubao(dir);
    writeFileSync(
      join(dir, 'acp.json'),
      JSON.stringify({
        agents: [
          {
            id: 'doubao',
            name: 'Doubao',
            command: process.execPath,
            args: [scriptPath],
            models: ['person-deepseek-v4-1-flash-261017'],
          },
        ],
      }),
    );

    const s = bootServer();
    const threadId = 'chief-thr-9190';
    const chiefId = `chief-${s.user.id}-${s.team.id}`;
    const now = Date.now();
    s.db
      .insert(chief)
      .values({ id: chiefId, userId: s.user.id, teamId: s.team.id, createdAt: now })
      .onConflictDoNothing()
      .run();
    s.db
      .insert(chiefThread)
      .values({
        id: threadId,
        chiefId,
        userId: s.user.id,
        teamId: s.team.id,
        title: 'Coordinator',
        sessionId: '',
        sessionOpenedAt: now,
        createdAt: now,
        updatedAt: now,
      })
      .run();

    const registry = createCoordinatorRuntimeRegistry({
      overrides: { acp: createAcpOarRuntime(createHomeAcpRuntime(dir)) },
    });
    const supervisor = new OarCoordinatorSupervisor({
      db: s.db,
      store: oarStreamStoreOf(s),
      streamsDir: join(dir, 'streams'),
      attachmentsDir: s.attachmentsDir,
      machineHub: s.machineHub,
      hub: s.hub,
      user: s.user,
      box: s.secretBox,
      dataDir: dir,
      registry,
      loadAppendSystemPrompt: () => 'test prompt',
    });
    disposables.push(() => supervisor.disposeAll());

    const run = (prompt: string) =>
      supervisor.runTurn({
        teamId: s.team.id,
        threadId,
        kind: 'user',
        prompt,
        runtime: 'acp',
        provider: 'acp:doubao',
        model: 'doubao/person-deepseek-v4-1-flash-261017',
        cwd: dir,
      });

    const r1 = await run('Please dispatch a task to check package.json (CASE_FAKE_TODO_LINK)');
    expect(r1.status).toBe('failed');
    expect(r1.assistantText).toBe('');
    expect(r1.failureCode).toBe('model_unavailable');
    expect(r1.error).toMatch(/Cairn tools/i);

    for (const p of [
      'Please dispatch a task (CASE_NO_TOOL_ZH)',
      'Please dispatch a task (CASE_NO_TOOL_EN)',
      'Please dispatch a task to inspect package.json (CASE_UNBACKED_DISPATCH)',
    ]) {
      const r = await run(p);
      expect(r.status).toBe('failed');
      expect(r.assistantText).toBe('');
      expect(r.failureCode).toBe('model_unavailable');
    }

    const ok = await run('Reply with DOGFOOD_ACK_1 only.');
    expect(ok.status).toBe('completed');
    expect(ok.assistantText).toBe('DOGFOOD_ACK_1');

    const stepId = 'step-9190-fail';
    s.db
      .insert(routingRule)
      .values({
        id: 'rr-9190',
        teamId: s.team.id,
        use: 'coordinator',
        provider: 'acp:doubao',
        modelId: 'person-deepseek-v4-1-flash-261017',
        createdAt: now,
        updatedAt: now,
      })
      .run();
    s.db
      .insert(coordinatorInput)
      .values({
        id: 'ci-9190',
        stepId,
        threadId,
        state: 'consumed',
        entryId: 'entry-9190',
        kind: 'initial',
        content: 'dispatch task',
        ownerMessageIds: ['m-1'],
        createdAt: now + 10,
      })
      .run();
    const stepRow = coordinatorTurnRow(
      {
        id: 'ci-9190',
        stepId,
        threadId,
        state: 'consumed',
        content: 'dispatch task',
        ownerMessageIds: ['m-1'],
        createdAt: now + 10,
      },
      { projectId: null },
      { status: 'claimed', claimedAt: now + 10 },
    );
    settleCoordinatorTurn(
      {
        db: s.db,
        box: s.secretBox,
        hub: s.hub,
        convHub: s.convHub,
        machineHub: s.machineHub,
        reposDir: s.reposDir,
        attachmentsDir: s.attachmentsDir,
        skillsDir: s.skillsDir,
        user: s.user,
      },
      stepRow,
      {
        status: 'failed',
        errorMessage: r1.error ?? 'missing tools',
        failureCode: r1.failureCode,
        sessionId: r1.sessionId,
      },
    );
    expect(stoppedChiefModel(s.db, s.team.id, threadId)).toMatchObject({
      provider: 'acp:doubao',
      modelId: 'person-deepseek-v4-1-flash-261017',
      reason: 'unavailable',
      wholeProvider: false,
    });
  }, 20_000);
});
