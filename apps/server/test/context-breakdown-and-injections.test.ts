import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { contextBreakdownResponseSchema } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { chiefThread, chiefTurnUsage } from '../src/db/schema.js';
import { formatCoordinatorWakeTurnPrompt } from '../src/prompts/coordinator-wakes.js';
import {
  buildContextBreakdownResponse,
  contextInjectionLedgerPath,
  decomposeCoordinatorTurnPrompt,
  estimateTokens,
  extractWorkerTurnInjections,
  normalizeRuntimeCategoryKey,
  parseAppendSystemPromptSections,
  readContextInjectionLedger,
  recordContextTokenSnapshot,
  recordSessionInjections,
  recordTurnInjection,
} from '../src/runtime/coordinator/context-inspection.js';
import { coordinatorThreadRow } from '../src/runtime/coordinator/coordinator-store.js';
import { ensureChief } from '../src/runtime/coordinator/service.js';
import { oarStreamStoreOf } from '../src/runtime/oar/oar-worker-dispatch-context.js';
import { bootServer, req, type TestServer } from './helpers.js';

const tempDirs: string[] = [];
const servers: TestServer[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-context-inspection-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
  while (servers.length > 0) {
    servers.pop()?.dispose();
  }
});

describe('context-inspection', () => {
  test('estimateTokens distinguishes CJK density and ignores blanks', () => {
    expect(estimateTokens('   ')).toBe(0);
    const zh = estimateTokens('请帮我排查今天的上下文压缩问题');
    const en = estimateTokens('Please inspect the context compaction issue');
    expect(zh).toBeGreaterThan(5);
    expect(en).toBeGreaterThan(5);
  });

  test('parseAppendSystemPromptSections splits sections and redacts secrets', () => {
    const fakeSecret = ['sk-', '12345678', '90abcdef', '12345678', '90abcdef'].join('');
    const fakePair = `${['api', 'Key='].join('')}${fakeSecret}`;
    const prompt = [
      'You are the Cairn Coordinator.\nFollow strict evidence discipline.',
      `## Team Memory (MEMORY.md)\nPrefer concise Chinese replies.\n${fakePair}`,
      '## Team Skills (cairn MCP)\n- diagnosing-bugs\n- verify-cairn',
      '## Project Instructions\nAlways run tests on tw-dev-ts.',
    ].join('\n\n');

    const sections = parseAppendSystemPromptSections(prompt);
    expect(sections.map((s) => s.tag)).toEqual(['system', 'memory', 'skills', 'project']);
    expect(sections[1]?.name).toBe('Team Memory (MEMORY.md)');
    expect(sections[1]?.preview).not.toContain(fakeSecret);
    expect(sections.every((s) => s.tokens > 0)).toBe(true);
  });

  test('decomposeCoordinatorTurnPrompt separates user input from Cairn-injected blocks', () => {
    const composed = [
      '[Coordinator state at handoff]\nActive todos: #8853',
      '[Tools updated] Newly available (1): context_probe.',
      '[Memory updated]\nUser prefers Light mode screenshots.',
      '[Reminder]\nCite evidence tags.',
      '[Current message]\n把上下文面板打磨成参考图这样',
    ].join('\n\n');

    const turn = decomposeCoordinatorTurnPrompt({
      rawUserPrompt: '把上下文面板打磨成参考图这样',
      composedPrompt: composed,
      trigger: 'user',
      turnId: 'turn-3',
      at: 1_700_000_000_000,
      turnIndex: 3,
    });

    expect(turn.parts.map((p) => p.kind)).toEqual([
      'handoff_state',
      'tools_changed',
      'memory_tail',
      'reanchor',
      'user_input',
    ]);
    expect(turn.injectedTokens).toBeGreaterThan(0);
    expect(turn.userTokens).toBeGreaterThan(0);
    expect(turn.totalTokens).toBe(turn.injectedTokens + turn.userTokens);
    expect(turn.parts.at(-1)?.preview).toBe('把上下文面板打磨成参考图这样');
  });

  test('decomposeCoordinatorTurnPrompt unwraps worker_completion wrapper instructions', () => {
    const composed = formatCoordinatorWakeTurnPrompt({
      kind: 'worker_completion',
      prompt: 'PR #8853 passed checks.',
    });
    const turn = decomposeCoordinatorTurnPrompt({
      rawUserPrompt: 'PR #8853 passed checks.',
      composedPrompt: composed,
      trigger: 'worker_completion',
      at: 1_700_000_001_000,
      turnIndex: 4,
    });
    expect(turn.parts.map((p) => p.kind)).toEqual(['system_wrapper', 'user_input']);
    expect(turn.parts[1]?.preview).toBe('PR #8853 passed checks.');
  });

  test('sidecar ledger persists session injections, turn history (newest first), and token delta', () => {
    const dir = makeTempDir();
    recordSessionInjections(dir, 'sess-1', '## Team Memory (MEMORY.md)\nKeep replies crisp.');
    recordTurnInjection(dir, 'sess-1', {
      rawUserPrompt: 'first',
      composedPrompt: '[Tools updated] Added tool_a.\n\nfirst',
      trigger: 'user',
      at: 100,
    });
    recordTurnInjection(dir, 'sess-1', {
      rawUserPrompt: 'second',
      composedPrompt: 'second',
      trigger: 'user',
      at: 200,
    });
    recordContextTokenSnapshot(dir, 'sess-1', 120_000);
    recordContextTokenSnapshot(dir, 'sess-1', 166_000);

    const ledger = readContextInjectionLedger(contextInjectionLedgerPath(dir, 'sess-1'));
    expect(ledger.sessionInjections).toHaveLength(1);
    expect(ledger.turnInjections.map((t) => t.turnIndex)).toEqual([2, 1]);
    expect(ledger.previousContextTokens).toBe(120_000);
    expect(ledger.lastContextTokens).toBe(166_000);
  });

  test('buildContextBreakdownResponse preserves runtime items and adds delta_since_update', () => {
    const dir = makeTempDir();
    recordSessionInjections(dir, 'sess-rt', '## Team Memory (MEMORY.md)\nTest note');
    recordContextTokenSnapshot(dir, 'sess-rt', 744_000);
    recordContextTokenSnapshot(dir, 'sess-rt', 790_000);
    const ledger = readContextInjectionLedger(contextInjectionLedgerPath(dir, 'sess-rt'));

    const res = buildContextBreakdownResponse({
      runtimeBreakdown: {
        tokens: 790_000,
        contextWindow: 1_000_000,
        categories: [
          { name: 'Messages', tokens: 671_000, kind: 'used' },
          {
            name: 'MCP tools',
            tokens: 21_000,
            kind: 'used',
            items: [{ name: 'cairn_status', tokens: 4_200 }],
          },
          { name: 'Autocompact buffer', tokens: 33_000, kind: 'reserved' },
          { name: 'Free space', tokens: 177_000, kind: 'free' },
          {
            name: 'MCP tools (deferred)',
            tokens: 251_000,
            kind: 'deferred',
            items: [{ name: 'github_search', tokens: 1_800 }],
          },
        ],
      },
      usage: null,
      compactAt: 967_000,
      runtime: 'claude-code',
      model: 'claude-opus-4-6',
      ledger,
    });

    expect(res.source).toBe('runtime');
    expect(res.deltaTokens).toBe(46_000);
    expect(res.categories.map((c) => c.key)).toEqual([
      'messages',
      'mcp_tools',
      'delta_since_update',
      'autocompact_buffer',
      'free_space',
      'mcp_tools_deferred',
    ]);
    expect(res.categories[1]?.items).toEqual([{ name: 'cairn_status', tokens: 4_200 }]);
    expect(res.sessionInjections).toHaveLength(1);
    expect(normalizeRuntimeCategoryKey('Custom agents', 'used')).toBe('custom_agents');
  });

  test('buildContextBreakdownResponse computes real MCP tool schema tokens and honest deferred rows', () => {
    const dir = makeTempDir();
    recordSessionInjections(
      dir,
      'sess-est',
      [
        '## Team Memory (MEMORY.md)\nConcise replies.',
        '## Team Skills (cairn MCP)\n- verify-cairn',
        '## Coordinator Protocol\nFollow plan.',
      ].join('\n\n'),
      [
        {
          name: 'dispatch_task',
          description: 'Dispatch a bounded Worker task with briefing and repository context.',
          inputSchema: {
            type: 'object',
            properties: {
              title: { type: 'string' },
              briefing: { type: 'string' },
            },
            required: ['title', 'briefing'],
          },
          alwaysLoad: true,
        },
        {
          name: 'reply_to_owner',
          description: 'Send a concise reply.',
          inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
          alwaysLoad: true,
        },
      ],
    );
    const ledger = readContextInjectionLedger(contextInjectionLedgerPath(dir, 'sess-est'));

    const res = buildContextBreakdownResponse({
      runtimeBreakdown: null,
      usage: { tokens: 50_000, contextWindow: 200_000, compactAt: 160_000 },
      compactAt: 160_000,
      runtime: 'pi',
      model: 'openai/gpt-5',
      ledger,
    });

    expect(res.source).toBe('estimated');
    expect(res.categories.some((c) => c.kind === 'deferred')).toBe(false);
    const mcpCat = res.categories.find((c) => c.key === 'mcp_tools');
    expect(mcpCat).toBeDefined();
    expect(mcpCat!.tokens).toBeGreaterThan(0);
    expect(mcpCat!.items?.[0]?.name).toBe('dispatch_task');
    expect(mcpCat!.items?.[0]?.tokens).toBeGreaterThan(mcpCat!.items?.[1]?.tokens ?? 0);
    const total = res.categories.reduce(
      (sum, c) => (c.kind === 'deferred' ? sum : sum + c.tokens),
      0,
    );
    expect(total).toBe(200_000);
    expect(res.categories.some((c) => c.key === 'messages')).toBe(true);
    expect(res.categories.some((c) => c.key === 'autocompact_buffer')).toBe(true);
    expect(res.categories.some((c) => c.key === 'free_space')).toBe(true);

    // Deferred tools appear only when explicitly marked alwaysLoad: false
    recordSessionInjections(dir, 'sess-def', '## Coordinator Protocol\nFollow plan.', [
      { name: 'always_tool', description: 'Always loaded.', alwaysLoad: true },
      { name: 'lazy_tool', description: 'Deferred connector tool.', alwaysLoad: false },
    ]);
    const defLedger = readContextInjectionLedger(contextInjectionLedgerPath(dir, 'sess-def'));
    const defRes = buildContextBreakdownResponse({
      runtimeBreakdown: null,
      usage: { tokens: 50_000, contextWindow: 200_000, compactAt: 160_000 },
      compactAt: 160_000,
      runtime: 'antigravity',
      model: 'claude-sonnet-5-5',
      ledger: defLedger,
    });
    const deferredCat = defRes.categories.find((c) => c.key === 'mcp_tools_deferred');
    expect(deferredCat?.tokens).toBeGreaterThan(0);
    expect(deferredCat?.items?.map((i) => i.name)).toEqual(['lazy_tool']);
  });

  test('extractWorkerTurnInjections returns newest-first redacted user records', () => {
    const fakeSecret = ['sk-', '12345678', '90abcdef', '12345678', '90abcdef'].join('');
    const fakePair = `${['api', 'Key='].join('')}${fakeSecret}`;
    const turns = extractWorkerTurnInjections([
      { kind: 'assistant', at: 1, payload: { text: 'ignored' } },
      { kind: 'user', at: 2, payload: { text: 'Task 1' } },
      {
        kind: 'user',
        at: 3,
        payload: { text: `Task 2 ${fakePair}` },
      },
    ]);
    expect(turns.map((t) => t.turnIndex)).toEqual([2, 1]);
    expect(turns[0]?.parts[0]?.preview).not.toContain(fakeSecret);
  });

  test('GET chief and worker context-breakdown endpoints return real session and turn data', async () => {
    const s = bootServer();
    servers.push(s);
    const chiefRow = ensureChief(s.svc, s.team.id);
    const threadRow = coordinatorThreadRow(s.svc, chiefRow);
    const threadId = threadRow.id;
    const now = Date.now();
    s.db
      .insert(chiefTurnUsage)
      .values({
        stepId: 'step-ctx-1',
        threadId,
        model: 'anthropic/claude-opus-4-6',
        accountId: 'acc-1',
        input: 1200,
        output: 400,
        cacheRead: 8000,
        cacheWrite: 1000,
        cacheWrite1h: 0,
        contextTokens: 50_000,
        contextWindow: 200_000,
        compactAt: 160_000,
        createdAt: now,
        firstReportAt: now,
      })
      .run();

    const coordDir = join(s.ctx.dataDir, 'coordinator');
    mkdirSync(coordDir, { recursive: true });
    const store = oarStreamStoreOf(s.ctx);
    const coord = await store.createSessionIfAbsent({
      teamId: s.team.id,
      kind: 'coordinator',
      runtime: 'claude',
      parentChiefThreadId: threadId,
      dispatchClientMessageId: threadId,
    });
    s.db
      .update(chiefThread)
      .set({ sessionId: coord.session.id, sessionRuntime: 'claude' })
      .where(eq(chiefThread.id, threadId))
      .run();
    recordSessionInjections(
      coordDir,
      coord.session.id,
      '## Team Memory (MEMORY.md)\nConcise replies.',
      [
        {
          name: 'reply_to_owner',
          description: 'Reply to the owner.',
          inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
          alwaysLoad: true,
        },
        {
          name: 'dispatch_task',
          description: 'Dispatch a bounded worker task.',
          inputSchema: { type: 'object', properties: { title: { type: 'string' } } },
          alwaysLoad: true,
        },
      ],
    );
    recordTurnInjection(coordDir, coord.session.id, {
      rawUserPrompt: 'Check context',
      composedPrompt: '[Reminder]\nCite evidence.\n\nCheck context',
      trigger: 'user',
      turnId: 'turn-1',
      at: now,
    });
    writeFileSync(
      join(coordDir, `${coord.session.id}.tools.json`),
      JSON.stringify({ tools: ['reply_to_owner', 'dispatch_task'] }),
    );

    const chiefRes = await req(
      s.app,
      'GET',
      `/api/teams/${s.team.id}/chief/threads/${threadId}/context-breakdown`,
    );
    expect(chiefRes.status).toBe(200);
    const chiefBody = contextBreakdownResponseSchema.parse(await chiefRes.json());
    expect(chiefBody.source).toBe('estimated');
    expect(chiefBody.runtime).toBe('claude');
    expect(chiefBody.model).toBe('anthropic/claude-opus-4-6');
    expect(chiefBody.tokens).toBe(50_000);
    expect(chiefBody.contextWindow).toBe(200_000);
    expect(chiefBody.sessionInjections).toHaveLength(1);
    expect(chiefBody.turnInjections).toHaveLength(1);
    expect(chiefBody.turnInjections[0]?.parts.map((p) => p.kind)).toEqual([
      'reanchor',
      'user_input',
    ]);
    const mcpCat = chiefBody.categories.find((c) => c.key === 'mcp_tools');
    expect(mcpCat?.tokens).toBeGreaterThan(0);
    expect(mcpCat?.items?.every((item) => item.tokens > 0)).toBe(true);
    expect([...(mcpCat?.items?.map((item) => item.name) ?? [])].sort()).toEqual([
      'dispatch_task',
      'reply_to_owner',
    ]);

    const missingRes = await req(
      s.app,
      'GET',
      `/api/teams/${s.team.id}/chief/threads/nonexistent/context-breakdown`,
    );
    expect(missingRes.status).toBe(404);

    // Worker session endpoint + GET /api/oar/sessions/:id context summary
    const worker = await store.createSession({
      teamId: s.team.id,
      kind: 'worker',
      runtime: 'pi',
    });
    await store.append({
      sessionId: worker.id,
      runEpoch: 1,
      records: [
        {
          oarSeq: 0,
          at: now,
          kind: 'user',
          payload: { text: 'Fix context ring parity' },
        },
        {
          oarSeq: 1,
          at: now + 100,
          kind: 'usage',
          payload: {
            model: 'openai/gpt-5',
            context: { tokens: 42_000, contextWindow: 200_000 },
          },
        },
      ],
    });

    const sessionRes = await req(s.app, 'GET', `/api/oar/sessions/${worker.id}`);
    expect(sessionRes.status).toBe(200);
    const sessionJson = (await sessionRes.json()) as {
      session: { context?: { tokens: number; contextWindow: number; compactAt?: number | null } };
    };
    expect(sessionJson.session.context?.tokens).toBe(42_000);
    expect(sessionJson.session.context?.contextWindow).toBe(200_000);
    expect(typeof sessionJson.session.context?.compactAt).toBe('number');

    const workerRes = await req(s.app, 'GET', `/api/oar/sessions/${worker.id}/context-breakdown`);
    expect(workerRes.status).toBe(200);
    const workerBody = contextBreakdownResponseSchema.parse(await workerRes.json());
    expect(workerBody.tokens).toBe(42_000);
    expect(workerBody.contextWindow).toBe(200_000);
    expect(workerBody.turnInjections).toHaveLength(1);
    expect(workerBody.turnInjections[0]?.parts[0]?.preview).toBe('Fix context ring parity');
  });
});
