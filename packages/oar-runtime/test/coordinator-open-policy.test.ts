import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { AcpOpenError, AcpSessionRuntime } from '../src/harnesses/acp/adapter.js';
import { sendAcpSessionOpenWithDoubaoFallback } from '../src/harnesses/acp/doubao-mcp-diagnostics.js';
import {
  type AcpToolPermissionPolicy,
  buildAcpWriteDenySandboxProfile,
  isAllowedAcpMcpToolTitle,
  readAcpToolPermissionPolicy,
  withAcpToolPermissionPolicy,
} from '../src/harnesses/acp/wire-helpers.js';

const POLICY: AcpToolPermissionPolicy = {
  kind: 'mcp-server-allowlist',
  allowedServerNames: ['cairn-coordinator'],
};

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

describe('Coordinator ACP session policy helpers', () => {
  it('roundtrips policy without mutating base SessionOptions and ignores malformed values', () => {
    const base = { cwd: '/tmp/x', model: 'acp/doubao' };
    const wrapped = withAcpToolPermissionPolicy(base, POLICY);
    expect(base).toEqual({ cwd: '/tmp/x', model: 'acp/doubao' });
    expect(readAcpToolPermissionPolicy(wrapped)).toEqual(POLICY);
    expect(readAcpToolPermissionPolicy(base)).toBeUndefined();
    expect(readAcpToolPermissionPolicy(null)).toBeUndefined();
    expect(
      readAcpToolPermissionPolicy({ __cairnAcpToolPermissionPolicy: { kind: 'other' } }),
    ).toBeUndefined();
  });

  it('matches exact mounted server prefixes only', () => {
    expect(isAllowedAcpMcpToolTitle('cairn-coordinator / list_tasks', ['cairn-coordinator'])).toBe(
      true,
    );
    expect(isAllowedAcpMcpToolTitle('cairn-coordinator /', ['cairn-coordinator'])).toBe(false);
    expect(isAllowedAcpMcpToolTitle('other / list_tasks', ['cairn-coordinator'])).toBe(false);
    expect(isAllowedAcpMcpToolTitle('cairn-coordinator / nested/tool', ['cairn-coordinator'])).toBe(
      false,
    );
    expect(isAllowedAcpMcpToolTitle('Write', ['cairn-coordinator'])).toBe(false);
  });
});

describe('Doubao MCP fallback fail-closed under Coordinator policy', () => {
  function fakeProc() {
    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    return {
      calls,
      proc: {
        stderrTailForDiagnostics: () => 'doubao_mcp_helper failed to spawn',
        sendRequest: async (method: string, params: Record<string, unknown>) => {
          calls.push({ method, params });
          if (params.mcpServers && (params.mcpServers as unknown[]).length === 0) {
            return { sessionId: 'sess-fallback-ok' };
          }
          throw new Error('doubao_mcp_helper failed to start (HELPER_UNAVAILABLE)');
        },
      },
    };
  }

  const baseArgs = {
    agentId: 'doubao',
    command: '/tmp/nonexistent-doubao-bin-for-unit-test',
    method: 'session/new',
    params: { cwd: '/tmp' },
    acpMcpServers: [{ name: 'cairn-coordinator', command: 'node', args: [] }],
    formatFailure: (err: unknown) => String(err),
  };

  it('throws AcpOpenError without retrying empty mcpServers when forbidMcpFallback is true', async () => {
    const f = fakeProc();
    await expect(
      sendAcpSessionOpenWithDoubaoFallback({
        ...baseArgs,
        proc: f.proc as never,
        forbidMcpFallback: true,
      }),
    ).rejects.toBeInstanceOf(AcpOpenError);
    expect(f.calls).toHaveLength(1);
    const firstServers = f.calls[0]?.params.mcpServers as unknown[];
    expect(firstServers).toHaveLength(1);
  });

  it('preserves legacy empty-mcpServers fallback when forbidMcpFallback is not set', async () => {
    const f = fakeProc();
    const res = await sendAcpSessionOpenWithDoubaoFallback({ ...baseArgs, proc: f.proc as never });
    expect(f.calls).toHaveLength(2);
    expect(f.calls[1]?.params.mcpServers).toEqual([]);
    expect(res.mcpFallback?.reason).toBe('HELPER_UNAVAILABLE');
  });
});

const MOCK_AGENT_CLEAN = `
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
let currentMode = process.env.MOCK_MODE || 'bypass_permissions';
let permLevel = currentMode === 'bypass_permissions' ? 'always_allow' : 'ask_risky';
const pending = new Map();
let nextPermId = 900;
const permOutcomes = [];
function send(obj) { process.stdout.write(JSON.stringify(obj) + '\\n'); }
function notify(update) { send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId: 's1', update } }); }
function askPerm(title, kind, rawInput) {
  return new Promise((resolve) => {
    const id = nextPermId++;
    pending.set(id, resolve);
    send({ jsonrpc: '2.0', id, method: 'session/request_permission', params: { sessionId: 's1', toolCall: { toolCallId: 'tc-' + id, title, kind, rawInput }, options: [{optionId:'allow_once',kind:'allow_once'},{optionId:'reject_once',kind:'reject_once'}] } });
  });
}
rl.on('line', async (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') {
    send({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: false } }, authMethods: [] } });
    return;
  }
  if (m.method === 'session/new') {
    if (process.env.MOCK_MODELESS === '1') {
      send({ jsonrpc: '2.0', id: m.id, result: { sessionId: 's1' } });
      return;
    }
    send({ jsonrpc: '2.0', id: m.id, result: { sessionId: 's1', modes: { currentModeId: currentMode, availableModes: [{id:'default'},{id:'auto'},{id:'bypass_permissions'}] }, configOptions: [{ id: '_permissions', currentValue: permLevel, options: [{value:'ask_always'},{value:'ask_risky'},{value:'always_allow'}] }] } });
    return;
  }
  if (m.method === 'session/set_config_option') {
    if (process.env.MOCK_MODELESS === '1') return;
    if (process.env.MOCK_STUBBORN !== '1') {
      permLevel = m.params.value;
      currentMode = permLevel === 'ask_always' ? 'default' : permLevel === 'ask_risky' ? 'auto' : 'bypass_permissions';
      notify({ sessionUpdate: 'current_mode_update', currentModeId: currentMode });
    }
    send({ jsonrpc: '2.0', id: m.id, result: { configOptions: [{ id: '_permissions', currentValue: permLevel }] } });
    return;
  }
  if (m.method === 'session/set_mode') {
    if (process.env.MOCK_MODELESS === '1') return;
    if (process.env.MOCK_STUBBORN !== '1') {
      currentMode = m.params.modeId;
      permLevel = currentMode === 'default' ? 'ask_always' : 'ask_risky';
      notify({ sessionUpdate: 'current_mode_update', currentModeId: currentMode });
    }
    send({ jsonrpc: '2.0', id: m.id, result: {} });
    return;
  }
  if (m.method === 'session/prompt') {
    const mcp = await askPerm('cairn-coordinator / list_tasks', 'other', {});
    const write = await askPerm('Write', 'edit', { file_path: 'a.txt', content: 'x' });
    send({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn', _permResults: [mcp, write] } });
    return;
  }
  if (m.id !== undefined && pending.has(m.id)) {
    pending.get(m.id)(m.result);
    pending.delete(m.id);
  }
});
`;

async function runMockOpen(env: Record<string, string>, policy?: AcpToolPermissionPolicy) {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-mock-acp-'));
  tempDirs.push(dir);
  const script = join(dir, 'mock-agent.mjs');
  writeFileSync(script, MOCK_AGENT_CLEAN, 'utf8');
  const records: Array<{ kind: string; payload?: unknown }> = [];
  const rt = new AcpSessionRuntime({
    agents: [
      {
        id: 'mock-acp',
        name: 'Mock ACP',
        command: process.execPath,
        args: [script],
        env: env as Record<string, string>,
      } as never,
    ],
  });
  const session = await rt.openSession({
    agentId: 'mock-acp',
    cwd: dir,
    permissionPolicy: 'allow_once',
    ...(policy !== undefined ? { toolPermissionPolicy: policy } : {}),
    events: {
      onRecord: (part) => {
        records.push(part as { kind: string; payload?: unknown });
      },
    },
  });
  return { session, records };
}

describe('AcpSessionRuntime strict Coordinator policy over real stdio JSON-RPC', () => {
  it('does not send set_mode or set_config_option to modeless agents and still gates Write vs MCP', async () => {
    const { session, records } = await runMockOpen({ MOCK_MODELESS: '1' }, POLICY);
    try {
      const res = await session.prompt('run');
      expect((res as { stopReason?: string }).stopReason).toBe('end_turn');
      const approvals = records
        .filter((r) => r.kind === 'approval')
        .map((r) => r.payload as { title?: string; outcome?: { optionId?: string } });
      expect(
        approvals.find((a) => a.title === 'cairn-coordinator / list_tasks')?.outcome?.optionId,
      ).toBe('allow_once');
      expect(approvals.find((a) => a.title === 'Write')?.outcome?.optionId).toBe('reject_once');
    } finally {
      await session.dispose();
    }
  }, 10000);

  it('forces default mode from bypass_permissions and gates Write vs mounted MCP permissions on prompt', async () => {
    const { session, records } = await runMockOpen({ MOCK_MODE: 'bypass_permissions' }, POLICY);
    try {
      const res = await session.prompt('run');
      expect((res as { stopReason?: string }).stopReason).toBe('end_turn');
      const approvals = records
        .filter((r) => r.kind === 'approval')
        .map((r) => r.payload as { title?: string; outcome?: { optionId?: string } });
      const mcpAns = approvals.find((a) => a.title === 'cairn-coordinator / list_tasks');
      const writeAns = approvals.find((a) => a.title === 'Write');
      expect(mcpAns?.outcome?.optionId).toBe('allow_once');
      expect(writeAns?.outcome?.optionId).toBe('reject_once');
    } finally {
      await session.dispose();
    }
  });

  it('fails closed with AcpOpenError when agent refuses to leave bypass_permissions', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-mock-acp-stubborn-'));
    tempDirs.push(dir);
    const script = join(dir, 'mock-agent.mjs');
    writeFileSync(script, MOCK_AGENT_CLEAN, 'utf8');
    const rt = new AcpSessionRuntime({
      agents: [
        {
          id: 'mock-acp',
          name: 'Mock ACP',
          command: process.execPath,
          args: [script],
          env: { MOCK_MODE: 'bypass_permissions', MOCK_STUBBORN: '1' },
        } as never,
      ],
    });
    await expect(
      rt.openSession({
        agentId: 'mock-acp',
        cwd: dir,
        toolPermissionPolicy: POLICY,
        events: { onRecord: () => {} },
      }),
    ).rejects.toBeInstanceOf(AcpOpenError);
  }, 15000);

  it('does not touch permission mode for non-policy Worker sessions on the same mock agent', async () => {
    const { session, records } = await runMockOpen({ MOCK_MODE: 'bypass_permissions' });
    try {
      await session.prompt('run');
      const approvals = records
        .filter((r) => r.kind === 'approval')
        .map((r) => r.payload as { title?: string; outcome?: { optionId?: string } });
      expect(approvals.find((a) => a.title === 'Write')?.outcome?.optionId).toBe('allow_once');
    } finally {
      await session.dispose();
    }
  });
});

describe('buildAcpWriteDenySandboxProfile (macOS Seatbelt write wall)', () => {
  it('emits realpath-resolved deny subpaths for cwd and protectedWritePaths on darwin when sandbox-exec exists', () => {
    const profile = buildAcpWriteDenySandboxProfile(
      '/tmp/coord-work',
      {
        kind: 'mcp-server-allowlist',
        allowedServerNames: ['cairn-coordinator'],
        protectedWritePaths: ['/tmp/coord-work', '/private/var/code "a"'],
      },
      {
        platform: 'darwin',
        exists: (p) => p === '/usr/bin/sandbox-exec',
        realpath: (p) => p.replace(/^\/tmp\//, '/private/tmp/'),
      },
    );
    expect(profile).not.toBeNull();
    expect(profile).toContain('(allow default)');
    expect(profile).toContain('(deny file-write* (subpath "/private/tmp/coord-work"))');
    expect(profile).toContain(String.raw`(deny file-write* (subpath "/private/var/code \"a\""))`);
    const matches = profile?.match(/\/private\/tmp\/coord-work/g) ?? [];
    expect(matches).toHaveLength(1);
  });

  it('returns null on non-darwin platforms or when sandbox-exec is missing (graceful fallback)', () => {
    const policy: AcpToolPermissionPolicy = {
      kind: 'mcp-server-allowlist',
      allowedServerNames: ['cairn-coordinator'],
    };
    expect(
      buildAcpWriteDenySandboxProfile('/tmp/x', policy, { platform: 'linux', exists: () => true }),
    ).toBeNull();
    expect(
      buildAcpWriteDenySandboxProfile('/tmp/x', policy, {
        platform: 'darwin',
        exists: () => false,
      }),
    ).toBeNull();
  });
});
