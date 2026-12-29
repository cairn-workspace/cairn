import { describe, expect, it } from 'vitest';
import {
  type AcpToolPermissionPolicy,
  acpClientRequestHandler,
} from '../src/harnesses/acp/wire-helpers.js';

const POLICY: AcpToolPermissionPolicy = {
  kind: 'mcp-server-allowlist',
  allowedServerNames: ['cairn-coordinator', 'ext-docs'],
};

function handler(policy?: AcpToolPermissionPolicy) {
  const records: unknown[] = [];
  const fn = acpClientRequestHandler({
    agentId: 'doubao',
    policy: 'allow_once',
    cwd: '/tmp/coord-work',
    runtimeSessionId: () => 'native-sess-1',
    onRecord: (part) => records.push(part),
    ...(policy !== undefined ? { toolPermissionPolicy: policy } : {}),
  } as Parameters<typeof acpClientRequestHandler>[0]);
  return { fn, records };
}

async function callPerm(
  fn: ReturnType<typeof handler>['fn'],
  toolCall: Record<string, unknown>,
  options = [
    { optionId: 'allow_once', kind: 'allow_once', name: 'Allow once' },
    { optionId: 'reject_once', kind: 'reject_once', name: 'Reject' },
  ],
) {
  return (await fn({
    id: 1,
    method: 'session/request_permission',
    params: { sessionId: 'native-sess-1', toolCall, options },
  })) as { outcome: { outcome: string; optionId?: string } };
}

describe('Coordinator ACP MCP-server permission allowlist', () => {
  it('allows mounted Cairn bridge and external MCP server tools (including bridge economy tools)', async () => {
    const { fn } = handler(POLICY);
    for (const title of [
      'cairn-coordinator / dispatch_task',
      'cairn-coordinator / list_tasks',
      'cairn-coordinator / mcp_call_tool',
      'cairn-coordinator / mcp_search_tools',
      'ext-docs / search_pages',
    ]) {
      const r = await callPerm(fn, { toolCallId: 'tc-1', title, kind: 'other', rawInput: {} });
      expect(r, title).toEqual({ outcome: { outcome: 'selected', optionId: 'allow_once' } });
    }
  });

  it('rejects native Write, Edit and Bash tools via reject_once instead of auto-approving them', async () => {
    const { fn } = handler(POLICY);
    const write = await callPerm(fn, {
      toolCallId: 'tc-w',
      title: 'Write',
      kind: 'edit',
      rawInput: { file_path: '/tmp/coord-work/a.html', content: '<html></html>' },
    });
    expect(write).toEqual({ outcome: { outcome: 'selected', optionId: 'reject_once' } });

    const bash = await callPerm(fn, {
      toolCallId: 'tc-b',
      title: 'Bash',
      kind: 'execute',
      rawInput: { command: 'echo hello' },
    });
    expect(bash).toEqual({ outcome: { outcome: 'selected', optionId: 'reject_once' } });
  });

  it('rejects lookalike or malformed server prefixes and falls back to cancelled when no reject option exists', async () => {
    const { fn } = handler(POLICY);
    for (const title of [
      'evilcairn-coordinator / list_tasks',
      'cairn-coordinator/list_tasks',
      'cairn-coordinator / ',
      ' cairn-coordinator / list_tasks',
      'cairn-coordinator / list_tasks extra',
      'Bash',
    ]) {
      const r = await callPerm(fn, { toolCallId: 'tc-x', title, kind: 'other', rawInput: {} });
      expect(r, title).toEqual({ outcome: { outcome: 'selected', optionId: 'reject_once' } });
    }
    const noOpts = await callPerm(
      fn,
      { toolCallId: 'tc-y', title: 'Write', kind: 'edit', rawInput: {} },
      [],
    );
    expect(noOpts).toEqual({ outcome: { outcome: 'cancelled' } });
  });

  it('does not restrict native tools when no allowlist policy is set (Worker behavior unchanged)', async () => {
    const { fn } = handler(undefined);
    const r = await callPerm(fn, {
      toolCallId: 'tc-w0',
      title: 'Write',
      kind: 'edit',
      rawInput: { file_path: '/tmp/coord-work/a.txt', content: 'ok' },
    });
    expect(r).toEqual({ outcome: { outcome: 'selected', optionId: 'allow_once' } });
  });
});
