import { helperPolicySchema, oarWorkerDispatchRequestSchema } from '@cairn/shared';
import { describe, expect, it } from 'vitest';
import {
  COORDINATOR_HELPER_BOUNDARY_NOTE,
  COORDINATOR_PROTOCOL_PROMPT,
} from '../src/prompts/coordinator.js';
import { buildWorkerHelperInstructions } from '../src/prompts/worker.js';
import { defaultAppendSystemPromptLoader } from '../src/services/coordinator/oar-coordinator-supervisor/prompts.js';
import { assertCoordinatorStablePrefix } from '../src/services/coordinator/prompt-split.js';
import {
  DEFAULT_HELPER_POLICY,
  resolveEffectiveHelperPolicy,
} from '../src/services/oar/hierarchical-workers.js';
import { buildOarAppendSystemPrompt } from '../src/services/oar/oar-control-plane-hooks.js';
import { bootServer } from './helpers.js';

describe('s158 P5 helperPolicy and Worker/Coordinator prompts', () => {
  it('validates task-level helperPolicy enum (inherit | none) in shared schemas', () => {
    expect(helperPolicySchema.parse('inherit')).toBe('inherit');
    expect(helperPolicySchema.parse('none')).toBe('none');
    expect(() => helperPolicySchema.parse('always')).toThrow();

    const parsed = oarWorkerDispatchRequestSchema.parse({
      prompt: 'Implement feature X',
      helperPolicy: 'none',
    });
    expect(parsed.helperPolicy).toBe('none');
  });

  it('resolves effective helperPolicy across team toggle and task override', () => {
    expect(DEFAULT_HELPER_POLICY).toBe('inherit');
    expect(resolveEffectiveHelperPolicy({})).toBe('enabled');
    expect(
      resolveEffectiveHelperPolicy({ teamHelpersEnabled: true, taskHelperPolicy: 'inherit' }),
    ).toBe('enabled');
    expect(
      resolveEffectiveHelperPolicy({ teamHelpersEnabled: true, taskHelperPolicy: 'none' }),
    ).toBe('disabled');
    expect(
      resolveEffectiveHelperPolicy({ teamHelpersEnabled: false, taskHelperPolicy: 'inherit' }),
    ).toBe('disabled');
  });

  it('builds Worker helper instructions for inherit and disables call_helper for none', () => {
    const enabledPrompt = buildWorkerHelperInstructions('inherit');
    expect(enabledPrompt).toContain('call_helper');
    expect(enabledPrompt).toContain('list_helper_options');
    expect(enabledPrompt).toContain('shared');
    expect(enabledPrompt).toContain('own');
    expect(enabledPrompt).toContain('merge_helper');
    expect(enabledPrompt).toContain('answer_helper');
    expect(enabledPrompt).toContain('wait_helpers');
    expect(enabledPrompt).toContain('workspaceMode: "shared"');
    expect(enabledPrompt).toContain('workspaceMode: "worktree"');
    expect(enabledPrompt).toContain('T0');
    expect(enabledPrompt).toContain('T1');
    expect(enabledPrompt).toContain('T2');
    expect(enabledPrompt).toContain('MAX_HELPER_DEPTH = 1');

    const disabledPrompt = buildWorkerHelperInstructions('none');
    expect(disabledPrompt).toContain('helperPolicy: none');
    expect(disabledPrompt).toContain('without invoking `call_helper`');
  });

  it('makes T1 review helper optional while keeping T0, T2, and none text unchanged', () => {
    const enabledLines = buildWorkerHelperInstructions('inherit').split('\n');
    const t0Line = enabledLines.find((line) => line.startsWith('- **T0'));
    const t1Line = enabledLines.find((line) => line.startsWith('- **T1'));
    const t2Line = enabledLines.find((line) => line.startsWith('- **T2'));

    expect(t0Line).toBe(
      '- **T0 (Trivial / Localized)**: single-spot or `< ~40`-line straightforward change with zero schema/protocol/UI-layout risk -> DO NOT invoke `call_helper`; implement and verify directly.',
    );
    expect(t2Line).toBe(
      '- **T2 (Cross-Cutting / Multi-Module)**: spans 2+ independent areas -> split cleanly into parallel isolated helpers using `workspaceMode: "worktree"` (for each helper\'s own git worktree), wait with `wait_helpers`, integrate via `merge_helper`, run combined verification, then do a final check.',
    );
    expect(t1Line).toBeDefined();
    expect(t1Line).not.toContain('then spawn **1 read-only review helper**');
    expect(t1Line).toContain('prove the change by its behaviour first');
    expect(t1Line).toContain('optional');
    expect(t1Line).toContain('migration');
    expect(t1Line).toContain('permissions');
    expect(t1Line).toContain('concurrency');

    expect(buildWorkerHelperInstructions('none')).toBe(
      [
        '## Helper Policy',
        'Helpers are disabled for this task (`helperPolicy: none`). Complete the implementation directly without invoking `call_helper`.',
      ].join('\n'),
    );
  });

  it('wires helperPolicy into buildOarAppendSystemPrompt without replacing base system prompt', () => {
    const s = bootServer();
    try {
      const inheritResult = buildOarAppendSystemPrompt(s.db, {
        teamId: s.team.id,
        agentId: null,
        projectId: null,
        helperPolicy: 'inherit',
      });
      expect(inheritResult.replaced).toBe(false);
      expect(inheritResult.appendSystemPrompt).toContain('call_helper');

      const noneResult = buildOarAppendSystemPrompt(s.db, {
        teamId: s.team.id,
        agentId: null,
        projectId: null,
        helperPolicy: 'none',
      });
      expect(noneResult.replaced).toBe(false);
      expect(noneResult.appendSystemPrompt).toContain('helperPolicy: none');
    } finally {
      s.dispose();
    }
  });

  it('includes Coordinator helper boundary note and keeps Coordinator prefix deterministic', async () => {
    expect(COORDINATOR_PROTOCOL_PROMPT.length).toBeLessThan(800);
    expect(() => assertCoordinatorStablePrefix(COORDINATOR_PROTOCOL_PROMPT)).not.toThrow();

    const s = bootServer();
    try {
      const prompt = await defaultAppendSystemPromptLoader(s.db)({
        teamId: s.team.id,
        threadId: 'thread-s158-boundary',
        projectId: null,
      });
      expect(prompt).toContain(COORDINATOR_HELPER_BOUNDARY_NOTE);
      expect(prompt).toContain('常用模型');
      expect(prompt).toContain('helperPolicy');
      expect(prompt).toContain('call_helper');
    } finally {
      s.dispose();
    }
  });
});
