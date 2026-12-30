import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import fc from 'fast-check';
import { describe, expect, test } from 'vitest';
import { startHostToolsBridge, startHttpHostToolsBridge } from '../src/mcp/mcp.js';
import { runStdioMcpBridge } from '../src/mcp/mcp-bridge.js';
import { McpResultGate, McpResultGateError, utf8SliceByBytes } from '../src/mcp/mcp-result-gate.js';

interface JsonRpcMessage {
  jsonrpc: '2.0';
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string };
}

function createStdioPeer() {
  const input = new PassThrough();
  const output = new PassThrough();
  const waiters = new Map<string, (message: JsonRpcMessage) => void>();
  const early = new Map<string, JsonRpcMessage>();
  let buffer = '';
  output.setEncoding('utf8');
  output.on('data', (chunk: string) => {
    buffer += chunk;
    for (;;) {
      const newline = buffer.indexOf('\n');
      if (newline < 0) break;
      const line = buffer.slice(0, newline).trim();
      buffer = buffer.slice(newline + 1);
      if (line === '') continue;
      const message = JSON.parse(line) as JsonRpcMessage;
      if (message.id === undefined || message.id === null) continue;
      const key = String(message.id);
      const waiter = waiters.get(key);
      if (waiter === undefined) early.set(key, message);
      else {
        waiters.delete(key);
        waiter(message);
      }
    }
  });
  return {
    input,
    output,
    send(message: JsonRpcMessage) {
      input.write(`${JSON.stringify(message)}\n`);
    },
    response(id: number | string): Promise<JsonRpcMessage> {
      const key = String(id);
      const existing = early.get(key);
      if (existing !== undefined) {
        early.delete(key);
        return Promise.resolve(existing);
      }
      return new Promise((resolve) => {
        waiters.set(key, resolve);
      });
    },
  };
}

async function parseHttpMcpJson(response: Response): Promise<JsonRpcMessage> {
  const contentType = response.headers.get('content-type') ?? '';
  const body = await response.text();
  if (contentType.includes('text/event-stream')) {
    const dataLine = body
      .split(/\r?\n/)
      .find((line) => line.startsWith('data:'))
      ?.slice(5)
      .trim();
    return JSON.parse(dataLine ?? '{}') as JsonRpcMessage;
  }
  return JSON.parse(body) as JsonRpcMessage;
}

function collectChunksByOffset(
  gate: McpResultGate,
  resultId: string,
  extraArgs: { jmespath?: string; startLine?: number; endLine?: number; contains?: string } = {},
): string {
  const parts: string[] = [];
  let offset = 0;
  for (let step = 0; step < 200; step += 1) {
    const raw = gate.query({ resultId, ...extraArgs, offset });
    expect(Buffer.byteLength(raw, 'utf8')).toBeLessThanOrEqual(gate.maxResultBytes);
    try {
      const envelope = JSON.parse(raw) as {
        truncated?: boolean;
        sample?: string;
        nextOffset?: number;
      };
      if (
        envelope !== null &&
        typeof envelope === 'object' &&
        envelope.truncated === true &&
        typeof envelope.sample === 'string' &&
        typeof envelope.nextOffset === 'number'
      ) {
        expect(envelope.nextOffset).toBeGreaterThan(offset);
        parts.push(envelope.sample);
        offset = envelope.nextOffset;
        continue;
      }
    } catch {
      parts.push(raw);
      return parts.join('');
    }
    parts.push(raw);
    return parts.join('');
  }
  throw new Error('exceeded maximum offset pagination steps');
}

describe('McpResultGate closed-loop pagination, diagnostics, and circuit breaker', () => {
  test('McpResultGate.query composes jmespath with startLine, endLine, contains, and offset', () => {
    const gate = new McpResultGate({ maxResultBytes: 8 * 1024 });
    const lines = Array.from({ length: 120 }, (_, i) => `rule-${i + 1}: ${'x'.repeat(150)}`);
    const payload = JSON.stringify({
      action: 'read',
      content: lines.join('\n'),
      version: 'sha256-test-v1',
    });

    const gated = gate.gate('memory_search', payload);
    expect(gated.gated).toBe(true);
    if (!gated.resultId) throw new Error('expected gated.resultId');
    const { resultId } = gated;

    const firstSlice = gate.query({
      resultId,
      jmespath: 'content',
      startLine: 1,
      endLine: 20,
    });
    expect(firstSlice.startsWith('rule-1: ')).toBe(true);
    expect(firstSlice).toContain('rule-20: ');
    expect(firstSlice).not.toContain('rule-21: ');

    const tailSlice = gate.query({
      resultId,
      jmespath: 'content',
      startLine: 101,
      endLine: 120,
    });
    expect(tailSlice.startsWith('rule-101: ')).toBe(true);
    expect(tailSlice).toContain('rule-120: ');

    const filtered = gate.query({
      resultId,
      jmespath: 'content',
      contains: 'rule-115:',
    });
    expect(filtered).toBe(lines[114]);

    const fullReassembled = collectChunksByOffset(gate, resultId, { jmespath: 'content' });
    expect(fullReassembled).toBe(lines.join('\n'));
  });

  test('utf8SliceByBytes and offset chunking reassemble arbitrary single-line, CJK, emoji, literal U+FFFD, and JSON-escaped strings losslessly', () => {
    expect(utf8SliceByBytes('abc\uFFFDdef', 6)).toBe('abc\uFFFD');
    expect(utf8SliceByBytes('abc\uFFFDdef', 8)).toBe('abc\uFFFDde');
    fc.assert(
      fc.property(
        fc.array(
          fc.constantFrom(
            'a'.repeat(120),
            '中'.repeat(80),
            '🚀'.repeat(60),
            '\uFFFD'.repeat(60),
            '"\\z'.repeat(60),
          ),
          { minLength: 10, maxLength: 22 },
        ),
        (chars) => {
          const longText = chars.join('');
          const payload = JSON.stringify({ singleLine: longText.replace(/\n/g, ' ') });
          const singleLine = (JSON.parse(payload) as { singleLine: string }).singleLine;
          const gate = new McpResultGate({ maxResultBytes: 1024, maxSampleBytes: 256 });
          const gated = gate.gate('big_tool', payload);
          if (!gated.gated) return;
          expect(gated.resultId).toBeDefined();
          const resultId = gated.resultId ?? '';
          const reassembled = collectChunksByOffset(gate, resultId, { jmespath: 'singleLine' });
          expect(reassembled).toBe(singleLine);
          expect(Buffer.byteLength(gated.text, 'utf8')).toBeLessThanOrEqual(4096);
        },
      ),
      { numRuns: 25 },
    );

    const gate = new McpResultGate({ maxResultBytes: 2048 });
    const megaSingleLine = '中文🚀"\\'.repeat(4_500);
    const gatedMega = gate.gate('single_line_tool', JSON.stringify({ content: megaSingleLine }));
    expect(gatedMega.gated).toBe(true);
    const reassembledMega = collectChunksByOffset(gate, gatedMega.resultId ?? '', {
      jmespath: 'content',
    });
    expect(reassembledMega).toBe(megaSingleLine);
  });

  test('explains JMESPath string-slice null and missing top-level keys, and trips a 3-strike circuit breaker without blocking advancing pagination', () => {
    const gate = new McpResultGate({ maxResultBytes: 1024 });
    const gated = gate.gate(
      'memory_search',
      JSON.stringify({ content: 'rule-line '.repeat(1200), version: 'v1' }),
    );
    const resultId = gated.resultId ?? '';
    expect(resultId).not.toBe('');

    expect(() => gate.query({ resultId, jmespath: 'content[0:1600]' })).toThrow(
      /only slices arrays, not strings[\s\S]*offset: 0/,
    );

    expect(() => gate.query({ resultId, jmespath: 'missingField' })).toThrow(
      /does not exist[\s\S]*content, version/,
    );

    expect(() => gate.query({ resultId, jmespath: 'content[0:800]' })).toThrow(
      /\[circuit_breaker\][\s\S]*json[\s\S]*offset: 0/,
    );

    try {
      gate.query({ resultId, jmespath: 'stillMissing' });
      expect.unreachable('should remain broken on repeated futile call');
    } catch (error) {
      expect(error).toBeInstanceOf(McpResultGateError);
      expect((error as Error).message).toContain('[circuit_breaker]');
    }

    const fullContent = collectChunksByOffset(gate, resultId, { jmespath: 'content' });
    expect(fullContent).toBe('rule-line '.repeat(1200));
  });

  test('stdio and HTTP MCP bridges validate negative offset and serve nextOffset chunks inside the 8KB gate', async () => {
    const singleLine = Array.from({ length: 400 }, (_, i) => `seg-${i + 1}-${'m'.repeat(30)}`).join(
      '|',
    );
    const expected = {
      action: 'read',
      content: singleLine,
      version: 'sha256-chunked',
    };
    const directory = mkdtempSync(join(tmpdir(), 'oar-gate-offset-'));

    const stdioBridge = await startHostToolsBridge({
      directory,
      sessionId: 'gate-offset-stdio',
      tools: [
        {
          name: 'read_single_line',
          annotations: { readOnlyHint: true },
          inputSchema: { type: 'object', properties: {} },
          invoke: () => expected,
        },
      ],
    });
    const peer = createStdioPeer();
    const running = runStdioMcpBridge({
      socketPath: stdioBridge.socketPath,
      input: peer.input,
      output: peer.output,
    });

    const httpBridge = await startHttpHostToolsBridge({
      serverName: 'cairn_offset_http',
      tools: [
        {
          name: 'read_single_line',
          annotations: { readOnlyHint: true },
          inputSchema: { type: 'object', properties: {} },
          invoke: () => expected,
        },
      ],
    });

    try {
      peer.send({
        jsonrpc: '2.0',
        id: 'init',
        method: 'initialize',
        params: {
          protocolVersion: '2024-11-05',
          capabilities: {},
          clientInfo: { name: 'generic-cli', version: '1.0.0' },
        },
      });
      await peer.response('init');
      peer.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      peer.send({
        jsonrpc: '2.0',
        id: 'call-stdio',
        method: 'tools/call',
        params: { name: 'read_single_line', arguments: {} },
      });
      const stdioRes = await peer.response('call-stdio');
      const stdioPreview = JSON.parse(
        (stdioRes.result as { content: Array<{ text: string }> }).content[0]?.text ?? '{}',
      ) as { truncated: boolean; resultId: string };
      expect(stdioPreview.truncated).toBe(true);

      peer.send({
        jsonrpc: '2.0',
        id: 'bad-offset',
        method: 'tools/call',
        params: {
          name: 'query_result',
          arguments: { resultId: stdioPreview.resultId, offset: -5 },
        },
      });
      const badOffsetRes = await peer.response('bad-offset');
      expect(badOffsetRes.error?.code).toBe(-32602);

      const parts: string[] = [];
      let nextOffset = 0;
      for (let i = 0; i < 10; i += 1) {
        const reqId = `q-${i}`;
        peer.send({
          jsonrpc: '2.0',
          id: reqId,
          method: 'tools/call',
          params: {
            name: 'query_result',
            arguments: { resultId: stdioPreview.resultId, jmespath: 'content', offset: nextOffset },
          },
        });
        const resp = await peer.response(reqId);
        const text = (resp.result as { content: Array<{ text: string }> }).content[0]?.text ?? '';
        expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(8192);
        if (text.startsWith('{')) {
          const chunk = JSON.parse(text) as {
            truncated: boolean;
            sample: string;
            nextOffset: number;
          };
          parts.push(chunk.sample);
          nextOffset = chunk.nextOffset;
        } else {
          parts.push(text);
          break;
        }
      }
      expect(parts.join('')).toBe(singleLine);

      const httpServer = httpBridge.server as { url: string; headers?: Record<string, string> };
      const initRes = await fetch(httpServer.url, {
        method: 'POST',
        headers: {
          ...(httpServer.headers ?? {}),
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'http-init',
          method: 'initialize',
          params: {
            protocolVersion: '2024-11-05',
            capabilities: {},
            clientInfo: { name: 'codebuddy', version: '1.0.0' },
          },
        }),
      });
      expect(initRes.status).toBe(200);
      const mcpSessionId = initRes.headers.get('mcp-session-id');

      const httpCall = await fetch(httpServer.url, {
        method: 'POST',
        headers: {
          ...(httpServer.headers ?? {}),
          ...(mcpSessionId ? { 'mcp-session-id': mcpSessionId } : {}),
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'http-call',
          method: 'tools/call',
          params: { name: 'read_single_line', arguments: {} },
        }),
      });
      const httpPreview = JSON.parse(
        ((await parseHttpMcpJson(httpCall)).result as { content: Array<{ text: string }> })
          .content[0]?.text ?? '{}',
      ) as { resultId: string };

      const badHttp = await fetch(httpServer.url, {
        method: 'POST',
        headers: {
          ...(httpServer.headers ?? {}),
          ...(mcpSessionId ? { 'mcp-session-id': mcpSessionId } : {}),
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 'http-bad-offset',
          method: 'tools/call',
          params: {
            name: 'query_result',
            arguments: { resultId: httpPreview.resultId, offset: -1 },
          },
        }),
      });
      const badHttpMsg = await parseHttpMcpJson(badHttp);
      expect(
        (badHttpMsg.result as { isError?: boolean; content: Array<{ text: string }> }).isError,
      ).toBe(true);
      expect(
        (badHttpMsg.result as { content: Array<{ text: string }> }).content[0]?.text,
      ).toContain('"offset"');
    } finally {
      peer.input.end();
      await running;
      await stdioBridge.close();
      await httpBridge.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});
