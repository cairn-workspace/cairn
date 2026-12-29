import type { AvailableInstallation, SessionOptions } from '@botiverse/oar';
import { harnessRuntimeSchema, OAR_MANAGED_HARNESSES } from '@cairn/shared';
import { describe, expect, test } from 'vitest';
import type { OarStreamRecordPart } from '../src/engine/stream-mapper.js';
import {
  createOarHarnessRegistry,
  isContextOverflowError,
  OAR_HARNESS_RUNTIME_IDS,
  type OarRuntimeSession,
  OPTIONAL_REFUSABLE_OPTIONS,
  openOarRuntimeSession,
  planContextCompaction,
  planHarnessDegradations,
  resolveOarHarnessRuntime,
  UnsupportedOptionError,
  verifierDisallowedToolsForRuntime,
} from '../src/index.js';

const INSTALLATION = {
  kind: 'available',
  via: 'executable',
  command: '/bin/fake',
  version: '1.0.0',
} as AvailableInstallation;

const fakeSession: OarRuntimeSession = {
  id: 'native-s250',
  rawEvents: () => () => {},
  prompt: async () => ({ kind: 'accepted' }),
  deliver: async () => ({ landed: 'queued', inputId: 'x', result: { kind: 'accepted' } }),
  abort: async () => ({ kind: 'accepted' }),
  dispose: async () => {},
};

describe('s250 unified OAR harness registry', () => {
  test('one registry serves every managed harness the schema and catalog name', () => {
    const managed = OAR_MANAGED_HARNESSES.map((h) => h.id);
    const schema = harnessRuntimeSchema.options.filter((id) => id !== 'acp');
    expect(OAR_HARNESS_RUNTIME_IDS).toHaveLength(21);
    expect([...OAR_HARNESS_RUNTIME_IDS].sort()).toEqual([...managed].sort());
    expect([...OAR_HARNESS_RUNTIME_IDS].sort()).toEqual([...schema].sort());
    const piRuntime = { id: 'pi' } as never;
    for (const id of OAR_HARNESS_RUNTIME_IDS) {
      expect(resolveOarHarnessRuntime(id, { piRuntime }).id).toBe(id);
    }
  });

  test('a registry reports every harness and honours per-runtime overrides and the host pi entry', () => {
    const piRuntime = { id: 'pi', marker: 'server-rpc' } as never;
    const kimi = { id: 'kimi', marker: 'fake' } as never;
    const registry = createOarHarnessRegistry({ piRuntime, overrides: { kimi } });
    expect(registry.list()).toEqual(OAR_HARNESS_RUNTIME_IDS);
    expect(registry.has('cursor')).toBe(true);
    expect(registry.has('acp')).toBe(false);
    expect(registry.has('not-a-harness')).toBe(false);
    expect(registry.get('pi')).toBe(piRuntime);
    expect(registry.get('kimi')).toBe(kimi);
    expect(registry.get('qoder').id).toBe('qoder');
  });
});

describe('s250 ① refusable optional session options degrade instead of failing the session', () => {
  test('covers the Cairn-injected optional options', () => {
    for (const option of [
      'appendSystemPrompt',
      'endTurnProcessesOnAbort',
      'nativeMemoryDefault',
      'name',
      'sessionLogUpload',
      'userQuestions',
      'modelRequests',
      'effortFallback',
      'serviceTierFallback',
      'resumeCwdPageTimeoutMs',
    ]) {
      expect(OPTIONAL_REFUSABLE_OPTIONS.has(option)).toBe(true);
    }
    for (const required of ['mcpServers', 'env', 'systemPrompt', 'outputSchema']) {
      expect(OPTIONAL_REFUSABLE_OPTIONS.has(required)).toBe(false);
    }
  });

  test('verifier role degrades disallowedTools cleanly on antigravity/ACP while non-verifier keeps strict refusal', async () => {
    const agyPlan = verifierDisallowedToolsForRuntime('antigravity', undefined, true);
    expect(agyPlan.disallowedTools).toBeUndefined();
    expect(agyPlan.preDroppedReason).toMatch(/disabledTools|tool-denial/i);

    const claudePlan = verifierDisallowedToolsForRuntime('claude', ['CustomWrite'], true);
    expect(claudePlan.preDroppedReason).toBeUndefined();
    expect(claudePlan.disallowedTools).toContain('Write');
    expect(claudePlan.disallowedTools).toContain('Edit');
    expect(claudePlan.disallowedTools).toContain('CustomWrite');

    const refusalClient = {
      probeInstallation: async () => INSTALLATION,
      openSession: async (_inst: typeof INSTALLATION, next: SessionOptions) => {
        if ('disallowedTools' in next) {
          throw new UnsupportedOptionError(
            'disallowedTools',
            'agy CLI ACP exposes no verified tool-denial channel',
          );
        }
        return fakeSession;
      },
    };

    await expect(
      openOarRuntimeSession(
        refusalClient,
        INSTALLATION,
        { cwd: '/tmp/s250', disallowedTools: ['Write'] },
        () => {},
      ),
    ).rejects.toThrow(UnsupportedOptionError);

    const dropped: OarStreamRecordPart[] = [];
    const opened = await openOarRuntimeSession(
      refusalClient,
      INSTALLATION,
      { cwd: '/tmp/s250', disallowedTools: ['Write', 'Edit'] },
      (parts) => dropped.push(...parts),
      { allowRefusedDisallowedTools: true },
    );
    expect(opened).toBe(fakeSession);
    expect(dropped).toHaveLength(1);
    expect(dropped[0]?.payload).toMatchObject({
      event: 'session_option_unsupported',
      option: 'disallowedTools',
    });
  });

  test('sessionLogUpload and userQuestions refusals are dropped one by one and recorded', async () => {
    const seen: SessionOptions[] = [];
    const dropped: OarStreamRecordPart[] = [];
    const options: SessionOptions = {
      cwd: '/tmp/s250',
      sessionLogUpload: 'off',
      userQuestions: 'host',
    };
    const opened = await openOarRuntimeSession(
      {
        probeInstallation: async () => INSTALLATION,
        openSession: async (_installation, next) => {
          seen.push({ ...next });
          if ('sessionLogUpload' in next) {
            throw new UnsupportedOptionError('sessionLogUpload', 'no upload');
          }
          if ('userQuestions' in next) {
            throw new UnsupportedOptionError('userQuestions', 'no questions');
          }
          return fakeSession;
        },
      },
      INSTALLATION,
      options,
      (parts) => dropped.push(...parts),
    );
    expect(opened).toBe(fakeSession);
    expect(seen).toHaveLength(3);
    expect(seen[2]).toEqual({ cwd: '/tmp/s250' });
    expect(dropped.map((part) => (part.payload as { option?: string }).option)).toEqual([
      'sessionLogUpload',
      'userQuestions',
    ]);
  });

  test('a refusal of a required option still fails loudly', async () => {
    await expect(
      openOarRuntimeSession(
        {
          probeInstallation: async () => INSTALLATION,
          openSession: async () => {
            throw new UnsupportedOptionError('mcpServers', 'no mcp');
          },
        },
        INSTALLATION,
        { cwd: '/tmp/s250', mcpServers: [] },
        () => {},
      ),
    ).rejects.toBeInstanceOf(UnsupportedOptionError);
  });
});

describe('s250 ② context compaction routes through single-source shadow handoff', () => {
  test('always routes via shadow_compaction handoff regardless of manualCompaction declaration', () => {
    expect(
      planContextCompaction({ kind: 'supported', activeTurn: 'reject' }, { canCompact: true }),
    ).toEqual({ route: 'handoff', reason: 'shadow_compaction' });
    expect(
      planContextCompaction({ kind: 'supported', activeTurn: 'queue' }, { canCompact: false }),
    ).toEqual({ route: 'handoff', reason: 'shadow_compaction' });
    expect(
      planContextCompaction({ kind: 'unsupported', reason: 'no /compact' }, { canCompact: true }),
    ).toEqual({ route: 'handoff', reason: 'shadow_compaction' });
    expect(planContextCompaction(undefined, { canCompact: true })).toEqual({
      route: 'handoff',
      reason: 'shadow_compaction',
    });
  });
});

describe('s250 ③ hot-switch controls degrade by session capabilities', () => {
  test('every control is labelled native or with its fallback', () => {
    const plan = planHarnessDegradations({
      runtime: 'devin',
      declaration: {
        sideQuestion: false,
        refusedSessionOptions: { mcpServerCredentials: 'no creds' },
        manualCompaction: { kind: 'unsupported', reason: 'devin has none' },
      },
      session: { canSteer: false, canCompact: false },
      droppedOptions: ['appendSystemPrompt'],
    });
    const byControl = Object.fromEntries(plan.map((entry) => [entry.control, entry.mode]));
    expect(byControl).toEqual({
      model_switch: 'cold_reopen',
      thinking_depth: 'cold_reopen',
      side_question: 'isolated_read_only',
      mcp: 'credential_free_bridge',
      steer: 'queued_turn',
      compaction: 'handoff',
      system_prompt: 'inline_first_turn',
    });
    for (const entry of plan) expect(entry.reason.length).toBeGreaterThan(0);
  });

  test('a runtime that cannot pick models and refuses MCP is marked unavailable', () => {
    const plan = planHarnessDegradations({
      runtime: 'dim',
      supportsModelSelection: false,
      declaration: {
        sideQuestion: true,
        refusedSessionOptions: { mcpServers: 'no mcp', effortFallback: 'no effort' },
        manualCompaction: { kind: 'supported', activeTurn: 'reject' },
      },
      session: { canSteer: true, canCompact: true },
      droppedOptions: [],
    });
    const byControl = Object.fromEntries(plan.map((entry) => [entry.control, entry.mode]));
    expect(byControl).toMatchObject({
      model_switch: 'unavailable',
      thinking_depth: 'unavailable',
      side_question: 'native',
      mcp: 'unavailable',
      steer: 'native',
      compaction: 'handoff',
      system_prompt: 'native',
    });
  });

  test('reports effortFallback detail, empty vs non-empty mcpTransports, and classifies context overflow errors', () => {
    const withRestrictions = planHarnessDegradations({
      runtime: 'codex',
      supportsModelSelection: true,
      declaration: {
        refusedSessionOptions: { effortFallback: 'fixed set' },
        mcpTransports: [],
      },
      session: { canSteer: true, canCompact: true },
      droppedOptions: [],
    });
    const byControlRestricted = Object.fromEntries(withRestrictions.map((e) => [e.control, e]));
    expect(byControlRestricted.thinking_depth).toEqual({
      control: 'thinking_depth',
      mode: 'cold_reopen',
      reason: 'effort applies on reopen, exact levels only (fixed set)',
    });
    expect(byControlRestricted.mcp).toEqual({
      control: 'mcp',
      mode: 'unavailable',
      reason: 'no MCP transport',
    });

    const withNativeMcp = planHarnessDegradations({
      runtime: 'codex',
      supportsModelSelection: true,
      declaration: {
        mcpTransports: ['stdio'],
      },
      session: { canSteer: true, canCompact: true },
      droppedOptions: [],
    });
    const byControlNative = Object.fromEntries(withNativeMcp.map((e) => [e.control, e]));
    expect(byControlNative.thinking_depth?.reason).toBe(
      'effort applies when the native session reopens',
    );
    expect(byControlNative.mcp).toEqual({
      control: 'mcp',
      mode: 'native',
      reason: 'native MCP servers',
    });

    expect(isContextOverflowError('API error: prompt is too long for this model')).toBe(true);
    expect(isContextOverflowError('context_length_exceeded')).toBe(true);
    expect(isContextOverflowError('rate_limited')).toBe(false);
    expect(isContextOverflowError(undefined)).toBe(false);
  });
});
