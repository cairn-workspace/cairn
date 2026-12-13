import { defineRuntime } from '@botiverse/oar';
import { createSubagents, formatReport, parseReport, reportOrigin } from '@botiverse/oar/agents';
import { describe, expect, test } from 'vitest';

describe('hierarchical workers P0 contract: createSubagents + ACP Runtime wrapper', () => {
  test('accepts a custom defineRuntime({ id: "acp" }) inside createSubagents({ runtimes }) and preserves refusedSessionOptions', async () => {
    const acpRuntime = defineRuntime({
      id: 'acp',
      installation: async () => ({
        kind: 'available',
        via: 'executable',
        command: 'acp-custom-agent',
        version: '1.0.0',
      }),
      session: async () => {
        throw new Error('probe-only');
      },
      refusedSessionOptions: {
        nativePermissions: 'ACP adapter auto-answers permissions per Cairn policy',
        mcpServers: 'ACP adapter does not inject host MCP servers',
        disallowedTools: 'ACP adapter does not enforce tool denylists',
        env: 'ACP adapter inherits sanitized daemon environment only',
      },
    });

    expect(acpRuntime.id).toBe('acp');
    expect(acpRuntime.refusedSessionOptions?.nativePermissions).toMatch(/permission/i);

    const crew = createSubagents({ runtimes: new Map([[acpRuntime.id, acpRuntime]]) });
    expect(typeof crew.spawn).toBe('function');
    expect(typeof crew.onReport).toBe('function');
    expect(typeof crew.close).toBe('function');
    expect(crew.list()).toEqual([]);
    await crew.close();
  });

  test('formatReport / parseReport / reportOrigin round-trips helper report envelope cleanly', () => {
    const report = {
      id: 'helper-1',
      name: 'review-codex',
      runtime: 'codex',
      sessionId: 'sess-helper-1',
      turn: 1,
      outcome: { kind: 'completed' as const },
      text: 'Found 2 review issues in settings toggle.',
      endedAt: Date.now(),
    };
    const origin = reportOrigin(report);
    expect(origin.kind).toBe('notification');

    const formatted = formatReport(report);
    expect(formatted).toContain('review-codex');
    expect(formatted).toContain('Found 2 review issues');

    const parsed = parseReport(formatted);
    expect(parsed).not.toBeNull();
    expect(parsed?.id).toBe('helper-1');
    expect(parsed?.outcome).toEqual({ kind: 'completed' });
    expect(parsed?.body).toContain('Found 2 review issues');
  });
});
