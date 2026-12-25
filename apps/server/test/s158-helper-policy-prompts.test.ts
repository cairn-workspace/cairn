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
