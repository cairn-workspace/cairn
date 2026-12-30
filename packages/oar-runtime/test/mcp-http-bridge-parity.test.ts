import { afterEach, describe, expect, test } from 'vitest';
import {
  ensureHostToolsReadyAfterOpen,
  HostToolsUnavailableError,
} from '../src/engine/adapter-host-tools-readiness.js';
import { type HttpHostToolsBridge, startHttpHostToolsBridge } from '../src/mcp/mcp-http-bridge.js';

const bridges: HttpHostToolsBridge[] = [];

afterEach(async () => {
  while (bridges.length > 0) {
    const bridge = bridges.pop();
    if (bridge !== undefined) await bridge.close();
  }
});

async function postJsonRpc(
  bridge: HttpHostToolsBridge,
  body: Record<string, unknown>,
  headers: Record<string, string> = {},
): Promise<{ status: number; json: Record<string, unknown>; sessionId: string | null }> {
  if (!('url' in bridge.server)) throw new Error('expected http server');
  const res = await fetch(bridge.server.url, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(bridge.server.headers ?? {}),
      ...headers,
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  const dataLine = text.split('\n').find((line) => line.startsWith('data:'));
  const json = JSON.parse(dataLine !== undefined ? dataLine.slice(5).trim() : text) as Record<
    string,
    unknown
  >;
  return { status: res.status, json, sessionId: res.headers.get('mcp-session-id') };
}

describe('issue #8184 G1.2: HTTP host-tools bridge parity with Unix bridge', () => {
  test('tracks tools/list readiness via resetOpenReadiness and lastToolsListCompletedAt', async () => {
    const bridge = await startHttpHostToolsBridge({
      tools: [
        {
          name: 'ping_host',
          description: 'Ping host',
          inputSchema: { type: 'object', properties: {} },
          alwaysLoad: true,
          invoke: () => 'pong',
        },
      ],
    });
    bridges.push(bridge);

    expect(typeof bridge.resetOpenReadiness).toBe('function');
    expect(typeof bridge.lastToolsListCompletedAt).toBe('function');
    expect(bridge.lastToolsListCompletedAt()).toBeNull();

    const init = await postJsonRpc(bridge, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'test', version: '1.0.0' },
      },
    });
    expect(init.status).toBe(200);
    const sessionHeaders: Record<string, string> =
      init.sessionId !== null ? { 'mcp-session-id': init.sessionId } : {};

    const listed = await postJsonRpc(
      bridge,
      { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
      sessionHeaders,
    );
    expect(listed.status).toBe(200);
    expect(typeof bridge.lastToolsListCompletedAt()).toBe('number');

    bridge.resetOpenReadiness();
    expect(bridge.lastToolsListCompletedAt()).toBeNull();

    await expect(
      ensureHostToolsReadyAfterOpen({
        readiness: bridge,
        openAttempt: async () => ({ id: 'sess_1' }),
        reopenAttempt: async () => ({ id: 'sess_2' }),
        disposeSession: async () => {},
        onLifecyclePart: () => {},
      }),
    ).rejects.toThrow(HostToolsUnavailableError);

    const readySession = await ensureHostToolsReadyAfterOpen({
      readiness: bridge,
      openAttempt: async () => {
        await postJsonRpc(
          bridge,
          { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} },
          sessionHeaders,
        );
        return { id: 'sess_3' };
      },
      reopenAttempt: async () => ({ id: 'sess_4' }),
      disposeSession: async () => {},
      onLifecyclePart: () => {},
    });
    expect(readySession.id).toBe('sess_3');
  });

  test('serves resources/list, resources/templates/list, resources/read, and tools/call over HTTP', async () => {
    const bridge = await startHttpHostToolsBridge({
      tools: [
        {
          name: 'echo_host',
          description: 'Echo input',
          inputSchema: {
            type: 'object',
            properties: { msg: { type: 'string' } },
            required: ['msg'],
          },
          alwaysLoad: true,
          invoke: (args) => `echo:${String(args.msg)}`,
        },
      ],
      resources: [
        {
          uri: 'cairn://test/guide',
          name: 'Test Guide',
          description: 'Guide resource',
          mimeType: 'text/markdown',
          text: '# Guide\nHello from HTTP bridge',
        },
      ],
    });
    bridges.push(bridge);

    const init = await postJsonRpc(bridge, {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'test', version: '1.0.0' },
      },
    });
    expect(init.status).toBe(200);
    const initResult = init.json.result as { capabilities?: { resources?: unknown } };
    expect(initResult.capabilities?.resources).toEqual({ listChanged: false });
    const sessionHeaders: Record<string, string> =
      init.sessionId !== null ? { 'mcp-session-id': init.sessionId } : {};

    const resList = await postJsonRpc(
      bridge,
      { jsonrpc: '2.0', id: 2, method: 'resources/list', params: {} },
      sessionHeaders,
    );
    expect(resList.status).toBe(200);
    expect(resList.json.result).toEqual({
      resources: [
        {
          uri: 'cairn://test/guide',
          name: 'Test Guide',
          description: 'Guide resource',
          mimeType: 'text/markdown',
        },
      ],
    });

    const templates = await postJsonRpc(
      bridge,
      { jsonrpc: '2.0', id: 3, method: 'resources/templates/list', params: {} },
      sessionHeaders,
    );
    expect(templates.status).toBe(200);
    expect(templates.json.result).toEqual({ resourceTemplates: [] });

    const readOk = await postJsonRpc(
      bridge,
      { jsonrpc: '2.0', id: 4, method: 'resources/read', params: { uri: 'cairn://test/guide' } },
      sessionHeaders,
    );
    expect(readOk.status).toBe(200);
    expect(readOk.json.result).toEqual({
      contents: [
        {
          uri: 'cairn://test/guide',
          mimeType: 'text/markdown',
          text: '# Guide\nHello from HTTP bridge',
        },
      ],
    });

    const readMissing = await postJsonRpc(
      bridge,
      { jsonrpc: '2.0', id: 5, method: 'resources/read', params: { uri: 'cairn://missing' } },
      sessionHeaders,
    );
    expect(readMissing.status).toBe(200);
    expect((readMissing.json.error as { code: number }).code).toBe(-32602);

    const called = await postJsonRpc(
      bridge,
      {
        jsonrpc: '2.0',
        id: 6,
        method: 'tools/call',
        params: { name: 'echo_host', arguments: { msg: 'hi' } },
      },
      sessionHeaders,
    );
    expect(called.status).toBe(200);
    expect(called.json.result).toMatchObject({
      content: [{ type: 'text', text: 'echo:hi' }],
    });
  });
});
