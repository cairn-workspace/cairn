import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AcpOpenError,
  AcpRequestRejectError,
  AcpSessionRuntime,
  collectDoubaoMcpHelperDiagnostics,
  isDoubaoMcpHelperUnavailableError,
} from '@cairn/oar-runtime/acp';
import { afterEach, describe, expect, test } from 'vitest';
import { sendAcpSessionOpenWithDoubaoFallback } from '../src/harnesses/acp/doubao-mcp-diagnostics.js';

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) rmSync(dir, { recursive: true, force: true });
  }
});

function createFakeDoubaoAgent(opts: {
  failNewWithMcp?: boolean;
  failNewAlways?: boolean;
  failLoadWithMcp?: boolean;
}) {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-doubao-helper-'));
  tempDirs.push(dir);
  const scriptPath = join(dir, 'fake-doubao-acp.mjs');
  const nativeLogDir = join(dir, 'doubao_cli', 'logs', 'native');
  mkdirSync(nativeLogDir, { recursive: true });
  writeFileSync(
    join(nativeLogDir, 'doubao-20261227-01.log'),
    [
      'INFO startup complete',
      'ERROR MCP_HELPER failed to spawn doubao_mcp_helper.exe (win32 err=2)',
      'ERROR mcp_runtime HELPER_UNAVAILABLE during stdio bridge init',
    ].join('\n'),
  );
  const lines = [
    "import { createInterface } from 'node:readline';",
    `const FAIL_NEW_WITH_MCP = ${JSON.stringify(Boolean(opts.failNewWithMcp))};`,
    `const FAIL_NEW_ALWAYS = ${JSON.stringify(Boolean(opts.failNewAlways))};`,
    `const FAIL_LOAD_WITH_MCP = ${JSON.stringify(Boolean(opts.failLoadWithMcp))};`,
    'const send = (msg) => process.stdout.write(JSON.stringify(msg) + "\\n");',
    'const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });',
    'rl.on("line", (raw) => {',
    '  if (!raw.trim()) return;',
    '  const msg = JSON.parse(raw);',
    '  if (msg.method === "initialize") return send({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: {} } } });',
    '  const hasMcp = Array.isArray(msg.params?.mcpServers) && msg.params.mcpServers.length > 0;',
    '  if (msg.method === "session/new") {',
    '    if (FAIL_NEW_ALWAYS || (FAIL_NEW_WITH_MCP && hasMcp)) return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "MCP Server startup failed: HELPER_UNAVAILABLE" } });',
    '    return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "doubao-sess-1" } });',
    '  }',
    '  if (msg.method === "session/load") {',
    '    if (FAIL_LOAD_WITH_MCP && hasMcp) return send({ jsonrpc: "2.0", id: msg.id, error: { code: -32000, message: "HELPER_UNAVAILABLE" } });',
    '    return send({ jsonrpc: "2.0", id: msg.id, result: { sessionId: msg.params.sessionId } });',
    '  }',
    '});',
  ];
  writeFileSync(scriptPath, lines.join('\n'), 'utf8');
  chmodSync(scriptPath, 0o755);
  return { dir, scriptPath, nativeLogDir };
}

describe('Doubao MCP HELPER_UNAVAILABLE diagnostics and recovery', () => {
  test('detects HELPER_UNAVAILABLE in error, rpc data, or stderr', () => {
    expect(isDoubaoMcpHelperUnavailableError(new Error('MCP error: HELPER_UNAVAILABLE'))).toBe(
      true,
    );
    expect(
      isDoubaoMcpHelperUnavailableError(
        new AcpRequestRejectError({
          code: -32000,
          message: 'failed',
          data: { code: 'HELPER_UNAVAILABLE' },
        }),
      ),
    ).toBe(true);
    expect(
      isDoubaoMcpHelperUnavailableError(new Error('generic'), 'doubao_mcp_helper.exe missing'),
    ).toBe(true);
    expect(isDoubaoMcpHelperUnavailableError(new Error('connection reset'), '')).toBe(false);
  });

  test('checks companion helper binary and extracts native log lines', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-doubao-diag-'));
    tempDirs.push(dir);
    const binPath = join(dir, 'doubao.exe');
    writeFileSync(binPath, '');
    const logDir = join(dir, 'logs');
    mkdirSync(logDir, { recursive: true });
    writeFileSync(
      join(logDir, 'doubao-20261227-10.log'),
      'INFO ok\nERROR MCP_HELPER pipe failed\nWARN HELPER_UNAVAILABLE\n',
    );

    const missing = collectDoubaoMcpHelperDiagnostics({
      command: binPath,
      platform: 'win32',
      logDir,
    });
    expect(missing.helperExists).toBe(false);
    expect(missing.helperPath).toContain('doubao_mcp_helper.exe');
    expect(missing.logLines).toEqual(['ERROR MCP_HELPER pipe failed', 'WARN HELPER_UNAVAILABLE']);
    expect(missing.summary).toContain('missing');
    expect(missing.summary).toContain('MCP_HELPER pipe failed');

    writeFileSync(join(dir, 'doubao_mcp_helper.exe'), '');
    const present = collectDoubaoMcpHelperDiagnostics({
      command: binPath,
      platform: 'win32',
      logDir,
    });
    expect(present.helperExists).toBe(true);
    expect(present.summary).toContain('present');
  });

  test('recovers Doubao session/new and session/load by retrying without MCP servers', async () => {
    const f1 = createFakeDoubaoAgent({ failNewWithMcp: true });
    const records: Array<{ kind: string; payload: Record<string, unknown> }> = [];
    const rt1 = new AcpSessionRuntime({
      agents: [{ id: 'doubao', name: 'Doubao', command: process.execPath, args: [f1.scriptPath] }],
    });
    const s1 = await rt1.openSession({
      agentId: 'doubao',
      cwd: f1.dir,
      env: { LOCALAPPDATA: f1.dir },
      mcpServers: [
        {
          name: 'cairn_host_tools',
          command: 'cairn',
          args: ['mcp-bridge', '--socket', '/tmp/s.sock'],
        },
      ],
      events: {
        onRecord: (part) =>
          records.push(part as { kind: string; payload: Record<string, unknown> }),
      },
    });
    expect(s1.sessionId).toBe('doubao-sess-1');
    const fb = records.find((r) => r.kind === 'lifecycle' && r.payload.event === 'mcp_fallback');
    expect(fb?.payload.reason).toBe('HELPER_UNAVAILABLE');
    expect(String(fb?.payload.diagnostics)).toContain('MCP_HELPER');
    await s1.dispose();

    const f2 = createFakeDoubaoAgent({ failLoadWithMcp: true });
    const rec2: Array<{ kind: string; payload: Record<string, unknown> }> = [];
    const rt2 = new AcpSessionRuntime({
      agents: [{ id: 'doubao', name: 'Doubao', command: process.execPath, args: [f2.scriptPath] }],
    });
    const s2 = await rt2.openSession({
      agentId: 'doubao',
      cwd: f2.dir,
      resume: 'doubao-resume-1',
      env: { LOCALAPPDATA: f2.dir },
      mcpServers: [
        {
          name: 'cairn_host_tools',
          command: 'cairn',
          args: ['mcp-bridge', '--socket', '/tmp/s.sock'],
        },
      ],
      events: {
        onRecord: (part) => rec2.push(part as { kind: string; payload: Record<string, unknown> }),
      },
    });
    expect(s2.sessionId).toBe('doubao-resume-1');
    expect(rec2.some((r) => r.kind === 'lifecycle' && r.payload.event === 'mcp_fallback')).toBe(
      true,
    );
    await s2.dispose();
  });

  test('non-Doubao agents do not drop MCP servers and double failure includes diagnostics', async () => {
    const f1 = createFakeDoubaoAgent({ failNewWithMcp: true });
    const nonDoubao = new AcpSessionRuntime({
      agents: [
        { id: 'other-agent', name: 'Other', command: process.execPath, args: [f1.scriptPath] },
      ],
    });
    await expect(
      nonDoubao.openSession({
        agentId: 'other-agent',
        cwd: f1.dir,
        mcpServers: [
          {
            name: 'cairn_host_tools',
            command: 'cairn',
            args: ['mcp-bridge', '--socket', '/tmp/s.sock'],
          },
        ],
        events: { onRecord: () => {} },
      }),
    ).rejects.toBeInstanceOf(AcpOpenError);

    const f2 = createFakeDoubaoAgent({ failNewAlways: true });
    const doubao = new AcpSessionRuntime({
      agents: [{ id: 'doubao', name: 'Doubao', command: process.execPath, args: [f2.scriptPath] }],
    });
    await expect(
      doubao.openSession({
        agentId: 'doubao',
        cwd: f2.dir,
        env: { LOCALAPPDATA: f2.dir },
        mcpServers: [
          {
            name: 'cairn_host_tools',
            command: 'cairn',
            args: ['mcp-bridge', '--socket', '/tmp/s.sock'],
          },
        ],
        events: { onRecord: () => {} },
      }),
    ).rejects.toThrow(/HELPER_UNAVAILABLE.*doubao_mcp_helper/i);
  });

  test('unwraps Windows .cmd shim and resolves bare doubao command on PATH for helper lookup', () => {
    const shimPath = 'C:\\Users\\hui\\.local\\doubao.cmd';
    const nativeExe = 'C:\\Users\\hui\\Programs\\doubao\\doubao.exe';
    const helperExe = 'C:\\Users\\hui\\Programs\\doubao\\doubao_mcp_helper.exe';
    const files = new Set([shimPath, nativeExe, helperExe]);
    const shimText = '@echo off\r\n"%~dp0..\\Programs\\doubao\\doubao.exe" %*\r\n';

    const fromShim = collectDoubaoMcpHelperDiagnostics({
      command: shimPath,
      platform: 'win32',
      exists: (p) => files.has(p),
      readShim: (p) => (p === shimPath ? shimText : null),
    });
    expect(fromShim.helperPath).toBe(helperExe);
    expect(fromShim.helperExists).toBe(true);

    const fromBare = collectDoubaoMcpHelperDiagnostics({
      command: 'doubao',
      platform: 'win32',
      env: { Path: 'C:\\Users\\hui\\Programs\\doubao' },
      exists: (p) => files.has(p),
    });
    expect(fromBare.helperPath).toBe(helperExe);
    expect(fromBare.helperExists).toBe(true);
  });

  test('finds Windows native logs using case-insensitive LocalAppData and UserProfile env keys', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-doubao-envcase-'));
    tempDirs.push(dir);
    const nativeLogDir = join(dir, 'doubao_cli', 'logs', 'native');
    mkdirSync(nativeLogDir, { recursive: true });
    writeFileSync(
      join(nativeLogDir, 'doubao-20261227-99.log'),
      'ERROR MCP_HELPER handshake timeout\n',
    );

    const diag = collectDoubaoMcpHelperDiagnostics({
      command: join(dir, 'doubao.exe'),
      platform: 'win32',
      env: { LocalAppData: dir },
    });
    expect(diag.logDir).toBe(nativeLogDir);
    expect(diag.logLines).toEqual(['ERROR MCP_HELPER handshake timeout']);
  });

  test('checks companion mcp_helper.dll presence on Windows and includes it in summary', () => {
    const nativeExe = 'C:\\Users\\hui\\Programs\\doubao\\doubao.exe';
    const helperExe = 'C:\\Users\\hui\\Programs\\doubao\\doubao_mcp_helper.exe';
    const helperDll = 'C:\\Users\\hui\\Programs\\doubao\\mcp_helper.dll';

    const quarantinedDll = collectDoubaoMcpHelperDiagnostics({
      command: nativeExe,
      platform: 'win32',
      exists: (p) => p === nativeExe || p === helperExe,
    });
    expect(quarantinedDll.helperExists).toBe(true);
    expect(quarantinedDll.helperDllPath).toBe(helperDll);
    expect(quarantinedDll.helperDllExists).toBe(false);
    expect(quarantinedDll.summary).toContain(`dll=${helperDll} (missing)`);

    const bothPresent = collectDoubaoMcpHelperDiagnostics({
      command: nativeExe,
      platform: 'win32',
      exists: (p) => p === nativeExe || p === helperExe || p === helperDll,
    });
    expect(bothPresent.helperDllExists).toBe(true);
    expect(bothPresent.summary).toContain(`dll=${helperDll} (present)`);

    const nonWindows = collectDoubaoMcpHelperDiagnostics({
      command: '/usr/local/bin/doubao',
      platform: 'darwin',
      exists: () => true,
    });
    expect(nonWindows.helperDllPath).toBeUndefined();
    expect(nonWindows.helperDllExists).toBeUndefined();
  });

  test('scans recent rotated native logs when the newest log has no helper error lines', () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-doubao-rotated-log-'));
    tempDirs.push(dir);
    const nativeLogDir = join(dir, 'doubao_cli', 'logs', 'native');
    mkdirSync(nativeLogDir, { recursive: true });
    const olderLog = join(nativeLogDir, 'doubao-20261227-01.log');
    const newerLog = join(nativeLogDir, 'doubao-20261227-02.log');
    writeFileSync(olderLog, 'ERROR MCP_HELPER pipe failed (err=5)\n');
    writeFileSync(newerLog, 'INFO rotated session startup ok\n');

    const diag = collectDoubaoMcpHelperDiagnostics({
      command: join(dir, 'doubao.exe'),
      platform: 'win32',
      env: { LOCALAPPDATA: dir },
    });
    expect(diag.logFile).toBe(olderLog);
    expect(diag.logLines).toEqual(['ERROR MCP_HELPER pipe failed (err=5)']);
  });

  test('locates Windows helper and dll for npm JS-wrapper .cmd shims and LocalAppData Programs install', () => {
    const shimPath = 'C:\\Users\\hui\\.local\\doubao.cmd';
    const jsEntry = 'C:\\Users\\hui\\.local\\node_modules\\@bytedance\\doubao-cli\\bin\\doubao.js';
    const jsHelper =
      'C:\\Users\\hui\\.local\\node_modules\\@bytedance\\doubao-cli\\bin\\doubao_mcp_helper.exe';
    const jsDll =
      'C:\\Users\\hui\\.local\\node_modules\\@bytedance\\doubao-cli\\bin\\mcp_helper.dll';
    const shimText =
      '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@bytedance\\doubao-cli\\bin\\doubao.js" %*\r\n';

    const fromJsPkg = collectDoubaoMcpHelperDiagnostics({
      command: shimPath,
      platform: 'win32',
      exists: (target) =>
        target === shimPath || target === jsEntry || target === jsHelper || target === jsDll,
      readShim: (target) => (target === shimPath ? shimText : null),
    });
    expect(fromJsPkg.helperPath).toBe(jsHelper);
    expect(fromJsPkg.helperExists).toBe(true);
    expect(fromJsPkg.helperDllPath).toBe(jsDll);
    expect(fromJsPkg.helperDllExists).toBe(true);

    const programsHelper =
      'C:\\Users\\hui\\AppData\\Local\\Programs\\doubao\\doubao_mcp_helper.exe';
    const programsDll = 'C:\\Users\\hui\\AppData\\Local\\Programs\\doubao\\mcp_helper.dll';
    const fromPrograms = collectDoubaoMcpHelperDiagnostics({
      command: shimPath,
      platform: 'win32',
      env: { LocalAppData: 'C:\\Users\\hui\\AppData\\Local' },
      exists: (target) =>
        target === shimPath ||
        target === jsEntry ||
        target === programsHelper ||
        target === programsDll,
      readShim: (target) => (target === shimPath ? shimText : null),
    });
    expect(fromPrograms.helperPath).toBe(programsHelper);
    expect(fromPrograms.helperExists).toBe(true);
    expect(fromPrograms.helperDllPath).toBe(programsDll);
    expect(fromPrograms.helperDllExists).toBe(true);

    const winPkgHelper =
      'C:\\Users\\hui\\.local\\node_modules\\@bytedance\\doubao-cli-win32-x64\\bin\\doubao_mcp_helper.exe';
    const winPkgDll =
      'C:\\Users\\hui\\.local\\node_modules\\@bytedance\\doubao-cli-win32-x64\\bin\\mcp_helper.dll';
    const fromWinPkg = collectDoubaoMcpHelperDiagnostics({
      command: shimPath,
      platform: 'win32',
      env: { LocalAppData: 'C:\\Users\\hui\\AppData\\Local' },
      exists: (target) =>
        target === shimPath ||
        target === jsEntry ||
        target === winPkgHelper ||
        target === winPkgDll,
      readShim: (target) => (target === shimPath ? shimText : null),
    });
    expect(fromWinPkg.helperPath).toBe(winPkgHelper);
    expect(fromWinPkg.helperExists).toBe(true);
    expect(fromWinPkg.helperDllPath).toBe(winPkgDll);
    expect(fromWinPkg.helperDllExists).toBe(true);

    const localBinHelper = 'C:\\Users\\hui\\AppData\\Local\\doubao_cli\\bin\\doubao_mcp_helper.exe';
    const localBinDll = 'C:\\Users\\hui\\AppData\\Local\\doubao_cli\\bin\\mcp_helper.dll';
    const fromLocalBin = collectDoubaoMcpHelperDiagnostics({
      command: shimPath,
      platform: 'win32',
      env: { LocalAppData: 'C:\\Users\\hui\\AppData\\Local' },
      exists: (target) =>
        target === shimPath ||
        target === jsEntry ||
        target === localBinHelper ||
        target === localBinDll,
      readShim: (target) => (target === shimPath ? shimText : null),
    });
    expect(fromLocalBin.helperPath).toBe(localBinHelper);
    expect(fromLocalBin.helperExists).toBe(true);
    expect(fromLocalBin.helperDllPath).toBe(localBinDll);
    expect(fromLocalBin.helperDllExists).toBe(true);
  });

  test('preserves process env LOCALAPPDATA when session env overlay omits it during fallback', async () => {
    const f = createFakeDoubaoAgent({ failNewWithMcp: true });
    const prevLocalAppData = process.env.LOCALAPPDATA;
    process.env.LOCALAPPDATA = f.dir;
    try {
      const records: Array<{ kind: string; payload: Record<string, unknown> }> = [];
      const runtime = new AcpSessionRuntime({
        agents: [{ id: 'doubao', name: 'Doubao', command: process.execPath, args: [f.scriptPath] }],
      });
      const session = await runtime.openSession({
        agentId: 'doubao',
        cwd: f.dir,
        env: { CAIRN_OVERLAY_ONLY: '1' },
        mcpServers: [
          {
            name: 'cairn-host',
            command: process.execPath,
            args: ['mcp-bridge', '--socket', '/tmp/s.sock'],
          },
        ],
        events: {
          onRecord: (part) =>
            records.push(part as { kind: string; payload: Record<string, unknown> }),
        },
      });
      const fb = records.find((r) => r.kind === 'lifecycle' && r.payload.event === 'mcp_fallback');
      expect(fb?.payload.reason).toBe('HELPER_UNAVAILABLE');
      expect(String(fb?.payload.diagnostics)).toContain('MCP_HELPER');
      await session.dispose();
    } finally {
      if (prevLocalAppData === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = prevLocalAppData;
    }
  });

  test('locates Windows helper for scripts/cli.js layout (bin, nested node_modules, LocalAppData) and emits remediation when missing', () => {
    const shimPath = 'C:\\Users\\hui\\.cli\\doubao.cmd';
    const scriptEntry =
      'C:\\Users\\hui\\.cli\\node_modules\\@bytedance\\doubao-cli\\scripts\\cli.js';
    const shimText =
      '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\@bytedance\\doubao-cli\\scripts\\cli.js" %*\r\n';

    const binHelper =
      'C:\\Users\\hui\\.cli\\node_modules\\@bytedance\\doubao-cli\\bin\\doubao_mcp_helper.exe';
    const binDll =
      'C:\\Users\\hui\\.cli\\node_modules\\@bytedance\\doubao-cli\\bin\\mcp_helper.dll';
    const fromBin = collectDoubaoMcpHelperDiagnostics({
      command: shimPath,
      platform: 'win32',
      exists: (target) =>
        target === shimPath || target === scriptEntry || target === binHelper || target === binDll,
      readShim: (target) => (target === shimPath ? shimText : null),
    });
    expect(fromBin.helperPath).toBe(binHelper);
    expect(fromBin.helperExists).toBe(true);
    expect(fromBin.helperDllExists).toBe(true);
    expect(fromBin.summary).not.toContain('remediation=');

    const nestedHelper =
      'C:\\Users\\hui\\.cli\\node_modules\\@bytedance\\doubao-cli\\node_modules\\@bytedance\\doubao-cli-win32-x64\\bin\\doubao_mcp_helper.exe';
    const nestedDll =
      'C:\\Users\\hui\\.cli\\node_modules\\@bytedance\\doubao-cli\\node_modules\\@bytedance\\doubao-cli-win32-x64\\bin\\mcp_helper.dll';
    const fromNested = collectDoubaoMcpHelperDiagnostics({
      command: shimPath,
      platform: 'win32',
      exists: (target) =>
        target === shimPath ||
        target === scriptEntry ||
        target === nestedHelper ||
        target === nestedDll,
      readShim: (target) => (target === shimPath ? shimText : null),
    });
    expect(fromNested.helperPath).toBe(nestedHelper);
    expect(fromNested.helperExists).toBe(true);

    const missing = collectDoubaoMcpHelperDiagnostics({
      command: shimPath,
      platform: 'win32',
      exists: (target) => target === shimPath || target === scriptEntry,
      readShim: (target) => (target === shimPath ? shimText : null),
    });
    expect(missing.helperExists).toBe(false);
    expect(missing.summary).toContain('remediation=reinstall @bytedance/doubao-cli');
  });

  test('retries once with mounted MCP servers on transient HELPER_UNAVAILABLE when helper exists under forbidMcpFallback', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'cairn-doubao-retry-'));
    tempDirs.push(dir);
    const binPath = join(dir, process.platform === 'win32' ? 'doubao.exe' : 'doubao');
    const helperPath = join(
      dir,
      process.platform === 'win32' ? 'doubao_mcp_helper.exe' : 'doubao_mcp_helper',
    );
    writeFileSync(binPath, '');
    writeFileSync(helperPath, '');
    if (process.platform === 'win32') writeFileSync(join(dir, 'mcp_helper.dll'), '');

    const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
    const proc = {
      stderrTailForDiagnostics: () => 'MCP_HELPER CONNECT_FAILED',
      sendRequest: async (method: string, params: Record<string, unknown>) => {
        calls.push({ method, params });
        if (calls.length === 1) {
          throw new Error('Internal error: MCP server startup failed. HELPER_UNAVAILABLE');
        }
        return { sessionId: 'sess-recovered' };
      },
    };
    const mcpServers = [{ name: 'cairn-coordinator', command: 'node', args: [] }];
    const result = await sendAcpSessionOpenWithDoubaoFallback({
      proc: proc as never,
      agentId: 'doubao',
      command: binPath,
      method: 'session/new',
      params: { cwd: dir },
      acpMcpServers: mcpServers,
      formatFailure: (err) => String(err),
      forbidMcpFallback: true,
      retryDelayMs: 0,
    });
    expect(result.response).toEqual({ sessionId: 'sess-recovered' });
    expect(result.mcpFallback).toBeUndefined();
    expect(calls).toHaveLength(2);
    expect(calls[1]?.params.mcpServers).toEqual(mcpServers);
  });
});
