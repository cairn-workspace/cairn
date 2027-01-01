import { describe, expect, test } from 'vitest';
import {
  CAIRN_OWNED_CAPABILITIES,
  declareAdapterCapabilities,
  type OwnedCapabilityStep,
  ownedDisallowedToolsForDeclaration,
  ownedDisallowedToolsForRuntime,
  ownedFirstTurnPromptGuidanceForDeclaration,
  ownedFirstTurnPromptGuidanceForRuntime,
  ownedPromptGuidanceForDeclaration,
  ownedPromptGuidanceForRuntime,
  resolveOwnedCapabilityPolicy,
} from '../src/engine/owned-capabilities.js';
import { ACP_ADAPTER_CAPABILITIES } from '../src/engine/session-options.js';
import { evaluateWorkerActionSafety } from '../src/engine/worker-safety.js';
import type { AcpStreamRecordPart } from '../src/harnesses/acp/translate.js';
import { acpClientRequestHandler } from '../src/harnesses/acp/wire-helpers.js';
import {
  OAR_HARNESS_RUNTIME_IDS,
  resolveOarHarnessRuntime,
} from '../src/harnesses/harness-registry.js';

const VALID_STEPS = new Set<OwnedCapabilityStep>([
  'disallow_tool',
  'refuse_permission',
  'prompt_guidance',
  'output_capture',
]);

describe('Cairn owned-capabilities contract across every harness', () => {
  test('every OAR harness and ACP resolves every owned capability to one of the four steps', () => {
    const expectedIds = CAIRN_OWNED_CAPABILITIES.map((c) => c.id);
    expect(expectedIds).toEqual(['publish_page', 'schedule', 'hand_over_file', 'ask_user']);

    for (const id of OAR_HARNESS_RUNTIME_IDS) {
      const runtime = resolveOarHarnessRuntime(id);
      const declaration = declareAdapterCapabilities(runtime);
      const policy = resolveOwnedCapabilityPolicy(declaration);
      expect(policy.map((p) => p.capability)).toEqual(expectedIds);
      for (const entry of policy) {
        expect(VALID_STEPS.has(entry.step)).toBe(true);
        expect(entry.cairnTool.length).toBeGreaterThan(0);
      }
    }

    const acpPolicy = resolveOwnedCapabilityPolicy(ACP_ADAPTER_CAPABILITIES);
    expect(acpPolicy.map((p) => p.capability)).toEqual(expectedIds);
    const acpByCap = Object.fromEntries(acpPolicy.map((p) => [p.capability, p.step]));
    expect(acpByCap).toEqual({
      publish_page: 'refuse_permission',
      schedule: 'refuse_permission',
      hand_over_file: 'output_capture',
      ask_user: 'output_capture',
    });
  });

  test('step precedence depends only on adapter declarations, never harness names', () => {
    const disallowPolicy = resolveOwnedCapabilityPolicy({
      refusedSessionOptions: {},
      supportsPermissionIntercept: true,
    });
    expect(disallowPolicy.every((p) => p.step === 'disallow_tool')).toBe(true);

    const permissionPolicy = resolveOwnedCapabilityPolicy({
      refusedSessionOptions: { disallowedTools: 'unsupported' },
      supportsPermissionIntercept: true,
    });
    expect(Object.fromEntries(permissionPolicy.map((p) => [p.capability, p.step]))).toEqual({
      publish_page: 'refuse_permission',
      schedule: 'refuse_permission',
      hand_over_file: 'prompt_guidance',
      ask_user: 'prompt_guidance',
    });

    const promptPolicy = resolveOwnedCapabilityPolicy({
      refusedSessionOptions: { disallowedTools: 'unsupported', systemPrompt: 'unsupported' },
      supportsPermissionIntercept: false,
    });
    expect(promptPolicy.every((p) => p.step === 'prompt_guidance')).toBe(true);

    const capturePolicy = resolveOwnedCapabilityPolicy({
      refusedSessionOptions: {
        disallowedTools: 'unsupported',
        appendSystemPrompt: 'unsupported',
        systemPrompt: 'unsupported',
      },
      supportsPermissionIntercept: false,
    });
    expect(capturePolicy.every((p) => p.step === 'output_capture')).toBe(true);
  });

  test('ownedDisallowedToolsForRuntime supplies harness tool names only when adapter allows disallowedTools', () => {
    const claudeDisallowed = ownedDisallowedToolsForRuntime('claude', undefined, true);
    expect(claudeDisallowed).toBeDefined();
    expect(claudeDisallowed).toContain('publish_page');
    expect(claudeDisallowed).toContain('schedule');
    expect(claudeDisallowed).toContain('CronCreate');

    const agyDisallowed = ownedDisallowedToolsForRuntime('antigravity', undefined, true);
    expect(agyDisallowed).toBeUndefined();

    const acpDisallowed = ownedDisallowedToolsForRuntime('acp', undefined, true);
    expect(acpDisallowed).toBeUndefined();

    const fromEmptyDecl = ownedDisallowedToolsForDeclaration({
      refusedSessionOptions: { disallowedTools: 'unsupported' },
    });
    expect(fromEmptyDecl).toEqual([]);
  });
});

test('ownedPromptGuidanceForDeclaration returns promptRule lines only for prompt_guidance capabilities when appendSystemPrompt is accepted', () => {
  const promptRules = ownedPromptGuidanceForDeclaration({
    refusedSessionOptions: { disallowedTools: 'unsupported' },
    supportsPermissionIntercept: false,
  });
  expect(promptRules).toEqual(CAIRN_OWNED_CAPABILITIES.map((c) => c.promptRule));

  const permissionPlusPrompt = ownedPromptGuidanceForDeclaration({
    refusedSessionOptions: { disallowedTools: 'unsupported' },
    supportsPermissionIntercept: true,
  });
  expect(permissionPlusPrompt).toEqual(
    CAIRN_OWNED_CAPABILITIES.filter((c) => !c.refuseAtPermission).map((c) => c.promptRule),
  );

  const disallowed = ownedPromptGuidanceForDeclaration({
    refusedSessionOptions: {},
    supportsPermissionIntercept: false,
  });
  expect(disallowed).toEqual([]);

  const refusedAppend = ownedPromptGuidanceForDeclaration({
    refusedSessionOptions: {
      disallowedTools: 'unsupported',
      appendSystemPrompt: 'unsupported',
    },
    supportsPermissionIntercept: false,
  });
  expect(refusedAppend).toEqual([]);
});

test('ownedPromptGuidanceForRuntime appends rules idempotently only when runtime needs prompt_guidance', () => {
  expect(ownedPromptGuidanceForRuntime('claude', undefined, true)).toBeUndefined();
  expect(ownedPromptGuidanceForRuntime('claude', 'project context', true)).toBe('project context');
  expect(ownedPromptGuidanceForRuntime('acp', undefined, true)).toBeUndefined();
  expect(ownedPromptGuidanceForRuntime('antigravity', 'project context', false)).toBe(
    'project context',
  );

  const promptRuntimeId = OAR_HARNESS_RUNTIME_IDS.find((id) => {
    const decl = declareAdapterCapabilities(resolveOarHarnessRuntime(id));
    return ownedPromptGuidanceForDeclaration(decl).length > 0;
  });
  expect(promptRuntimeId).toBeDefined();
  if (!promptRuntimeId) return;

  const bare = ownedPromptGuidanceForRuntime(promptRuntimeId, undefined, true);
  expect(bare).toBeDefined();
  expect(bare).toContain('Publish pages and HTML artifacts through Cairn outputs');
  expect(bare).toContain(
    'Reminders, recurring jobs, and task waits/timers use Cairn automations or watch',
  );

  const withContext = ownedPromptGuidanceForRuntime(promptRuntimeId, 'Base context.', true);
  expect(withContext?.startsWith('Base context.\n\n')).toBe(true);
  expect(withContext).toContain('Publish pages and HTML artifacts through Cairn outputs');

  const idempotent = ownedPromptGuidanceForRuntime(promptRuntimeId, withContext, true);
  expect(idempotent).toBe(withContext);
});

describe('evaluateWorkerActionSafety & ACP permission refusal for owned capabilities', () => {
  const cwd = '/tmp/cairn-owned-cap-ws';

  test('blocks harness publish and schedule tools while allowing ordinary reads, writes, and shell commands', () => {
    for (const toolTitle of [
      'publish',
      'publish_page',
      'deploy_page',
      'share_page',
      'publish_artifact',
      'schedule',
      'schedule_task',
      'create_schedule',
      'cron',
      'CronCreate',
      'set_reminder',
    ]) {
      expect(
        evaluateWorkerActionSafety({
          toolTitle,
          toolKind: 'execute',
          rawInput: { title: 'demo' },
          workspaceCwd: cwd,
        }),
      ).toMatchObject({ allowed: false, risk: 'owned_capability_bypass' });
    }

    const allowedOrdinary = [
      { toolTitle: 'Read', toolKind: 'read', rawInput: { path: 'src/schedule.ts' } },
      { toolTitle: 'Write', toolKind: 'edit', rawInput: { path: 'src/publish.ts', content: 'x' } },
      { toolTitle: 'Edit', toolKind: 'edit', rawInput: { path: 'docs/schedule.md' } },
      { toolTitle: 'write_file', toolKind: 'edit', rawInput: { path: 'out.html' } },
      { toolTitle: 'read_file', toolKind: 'read', rawInput: { path: 'README.md' } },
      {
        toolTitle: 'bash',
        toolKind: 'execute',
        rawInput: { command: 'git commit -m "publish schedule notes"' },
      },
    ];
    for (const input of allowedOrdinary) {
      expect(evaluateWorkerActionSafety({ ...input, workspaceCwd: cwd })).toEqual({
        allowed: true,
      });
    }
  });

  test('acpClientRequestHandler rejects publish and schedule permission requests and annotates safetyRisk', async () => {
    const records: AcpStreamRecordPart[] = [];
    const handler = acpClientRequestHandler({
      agentId: 'doubao',
      policy: 'allow_once',
      cwd,
      runtimeSessionId: () => 'sess-owned',
      onRecord: (part) => records.push(part),
    });

    const publishResult = await handler({
      id: 1,
      method: 'session/request_permission',
      params: {
        sessionId: 'sess-owned',
        toolCall: {
          toolCallId: 'tc-pub',
          title: 'publish_page',
          kind: 'other',
          rawInput: { html: '<h1>hi</h1>' },
        },
        options: [
          { optionId: 'opt-allow', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'opt-reject', name: 'Reject once', kind: 'reject_once' },
        ],
      },
    });
    expect(publishResult).toEqual({ outcome: { outcome: 'selected', optionId: 'opt-reject' } });
    expect(records[0]?.payload).toMatchObject({
      safetyBlocked: true,
      safetyRisk: 'owned_capability_bypass',
    });

    const writeResult = await handler({
      id: 2,
      method: 'session/request_permission',
      params: {
        sessionId: 'sess-owned',
        toolCall: {
          toolCallId: 'tc-write',
          title: 'Write',
          kind: 'edit',
          rawInput: { path: 'notes.md', content: 'hello' },
        },
        options: [
          { optionId: 'opt-allow', name: 'Allow once', kind: 'allow_once' },
          { optionId: 'opt-reject', name: 'Reject once', kind: 'reject_once' },
        ],
      },
    });
    expect(writeResult).toEqual({ outcome: { outcome: 'selected', optionId: 'opt-allow' } });
    expect(records[1]?.payload).not.toHaveProperty('safetyBlocked');
  });
});

describe('first-turn prompt guidance fallback for adapters refusing appendSystemPrompt (e.g. ACP / Doubao)', () => {
  test('delivers owned capability prompt rules on first turn for ACP including publish_page and schedule, idempotently', () => {
    const acpRules = ownedFirstTurnPromptGuidanceForDeclaration(ACP_ADAPTER_CAPABILITIES);
    expect(acpRules).toEqual(CAIRN_OWNED_CAPABILITIES.map((c) => c.promptRule));

    const claudeRules = ownedFirstTurnPromptGuidanceForDeclaration({
      refusedSessionOptions: {},
      supportsPermissionIntercept: false,
    });
    expect(claudeRules).toEqual([]);

    const prompt = 'Draw a diagram of the auth flow.';
    const acpPrompt = ownedFirstTurnPromptGuidanceForRuntime('acp', prompt, true);
    expect(acpPrompt).toContain('Publish pages and HTML artifacts through Cairn outputs');
    expect(acpPrompt).toContain(
      'Reminders, recurring jobs, and task waits/timers use Cairn automations or watch',
    );
    expect(acpPrompt).toContain('Deliver files through Cairn outputs inside the workspace');
    expect(acpPrompt.endsWith(prompt)).toBe(true);
    expect(ownedFirstTurnPromptGuidanceForRuntime('acp', acpPrompt, true)).toBe(acpPrompt);

    expect(ownedFirstTurnPromptGuidanceForRuntime('claude', prompt, true)).toBe(prompt);
    expect(ownedFirstTurnPromptGuidanceForRuntime('acp', prompt, false)).toBe(prompt);
  });
});
