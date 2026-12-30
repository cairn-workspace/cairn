import { describe, expect, test } from 'vitest';
import { startHttpHostToolsBridge } from '../src/mcp/mcp-http-bridge.js';
import { MCP_CALL_TOOL_NAME, MCP_SEARCH_TOOLS_NAME } from '../src/mcp/mcp-tool-economy.js';
import { lazyStdioMcp } from '../src/mcp/stdio-mcp-proxy.js';

describe('third-party MCP indexing and callability', () => {
  test('HTTP connector tools and lazy stdio MCP tools (including dynamically added via setTools) are searchable and callable via mcp_search_tools + mcp_call_tool', async () => {
    const called: Array<{ name: string; args: Record<string, unknown> }> = [];

    const coreTools = [
      {
        name: 'ask_user',
        alwaysLoad: true,
        description: 'Ask the owner a structured question.',
        inputSchema: { type: 'object', properties: { q: { type: 'string' } } },
        invoke: async () => 'asked',
      },
    ];

    const httpConnectorTools = [
      {
        name: 'connector_github__create_issue',
        description: 'Create a GitHub issue in a repository.',
        inputSchema: {
          type: 'object',
          properties: {
            repo: { type: 'string' },
            title: { type: 'string' },
          },
          required: ['repo', 'title'],
        },
        invoke: async (args: Record<string, unknown>) => {
          called.push({ name: 'connector_github__create_issue', args });
          return JSON.stringify({ created: true, repo: args.repo, title: args.title });
        },
      },
      {
        name: 'connector_linear__list_issues',
        alwaysLoad: false,
        description: 'List issues from Linear workspace.',
        inputSchema: {
          type: 'object',
          properties: { team: { type: 'string' } },
        },
        invoke: async (args: Record<string, unknown>) => {
          called.push({ name: 'connector_linear__list_issues', args });
          return JSON.stringify({ issues: ['LIN-1'] });
        },
      },
    ];

    const stdioProxy = lazyStdioMcp({
      slug: 'slack',
      command: 'node',
      args: ['-e', 'process.exit(0)'],
      tools: [
        {
          name: 'post_message',
          description: 'Post a message to a Slack channel.',
          inputSchema: {
            type: 'object',
            properties: { channel: { type: 'string' }, text: { type: 'string' } },
            required: ['channel', 'text'],
          },
        },
      ],
    });

    const bridge = await startHttpHostToolsBridge({
      serverName: 'cairn-worker',
      mcpLoadingTier: 'eager_needs_search',
      tools: [...coreTools, ...httpConnectorTools, ...stdioProxy.tools],
    });

    const httpServer = bridge.server as {
      type?: string;
      url: string;
      headers?: Record<string, string>;
    };
    const callBridge = async (method: string, params: Record<string, unknown> = {}) => {
      const res = await fetch(httpServer.url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...(httpServer.headers ?? {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      });
      const text = await res.text();
      const jsonLine = text.startsWith('{')
        ? text
        : (text
            .split('\n')
            .find((line) => line.startsWith('data: '))
            ?.slice(6) ?? '{}');
      return JSON.parse(jsonLine) as { result?: Record<string, unknown>; error?: unknown };
    };

    try {
      await callBridge('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'doubao', version: '1.0.0' },
      });

      const list1 = await callBridge('tools/list');
      const listedNames1 = ((list1.result?.tools as Array<{ name: string }>) ?? []).map(
        (t) => t.name,
      );
      expect(listedNames1).toContain('ask_user');
      expect(listedNames1).toContain(MCP_SEARCH_TOOLS_NAME);
      expect(listedNames1).toContain(MCP_CALL_TOOL_NAME);
      expect(listedNames1).not.toContain('connector_github__create_issue');
      expect(listedNames1).not.toContain('connector_linear__list_issues');
      expect(listedNames1).not.toContain('connector_slack__post_message');

      // Search HTTP connector & pre-cataloged stdio connector
      const ghSearch = await callBridge('tools/call', {
        name: MCP_SEARCH_TOOLS_NAME,
        arguments: { query: 'github create issue' },
      });
      const ghPayload = JSON.parse(
        ((ghSearch.result?.content as Array<{ text: string }>) ?? [])[0]?.text ?? '{}',
      ) as { matches: Array<{ name: string }> };
      expect(ghPayload.matches.some((m) => m.name === 'connector_github__create_issue')).toBe(true);

      const slackSearch = await callBridge('tools/call', {
        name: MCP_SEARCH_TOOLS_NAME,
        arguments: { query: 'slack post message' },
      });
      const slackPayload = JSON.parse(
        ((slackSearch.result?.content as Array<{ text: string }>) ?? [])[0]?.text ?? '{}',
      ) as { matches: Array<{ name: string }> };
      expect(slackPayload.matches.some((m) => m.name === 'connector_slack__post_message')).toBe(
        true,
      );

      // Call discovered HTTP connector through mcp_call_tool
      const callRes = await callBridge('tools/call', {
        name: MCP_CALL_TOOL_NAME,
        arguments: {
          name: 'connector_github__create_issue',
          arguments: { repo: 'cairn-workspace/cairn', title: 'Test issue' },
        },
      });
      expect(callRes.error).toBeUndefined();
      expect(called).toEqual([
        {
          name: 'connector_github__create_issue',
          args: { repo: 'cairn-workspace/cairn', title: 'Test issue' },
        },
      ]);

      // Dynamically add a newly discovered third-party stdio tool via bridge.setTools()
      const dynamicNotionTool = {
        name: 'connector_notion__append_block',
        alwaysLoad: false,
        description: 'Append a block to a Notion page.',
        inputSchema: {
          type: 'object',
          properties: { pageId: { type: 'string' }, markdown: { type: 'string' } },
          required: ['pageId', 'markdown'],
        },
        invoke: async (args: Record<string, unknown>) => {
          called.push({ name: 'connector_notion__append_block', args });
          return JSON.stringify({ appended: true, pageId: args.pageId });
        },
      };
      await bridge.setTools([
        ...coreTools,
        ...httpConnectorTools,
        ...stdioProxy.tools,
        dynamicNotionTool,
      ]);

      const notionSearch = await callBridge('tools/call', {
        name: MCP_SEARCH_TOOLS_NAME,
        arguments: { query: 'notion append block' },
      });
      const notionPayload = JSON.parse(
        ((notionSearch.result?.content as Array<{ text: string }>) ?? [])[0]?.text ?? '{}',
      ) as { matches: Array<{ name: string }> };
      expect(notionPayload.matches.some((m) => m.name === 'connector_notion__append_block')).toBe(
        true,
      );

      const notionCall = await callBridge('tools/call', {
        name: MCP_CALL_TOOL_NAME,
        arguments: {
          name: 'connector_notion__append_block',
          arguments: { pageId: 'pg-1', markdown: 'hello' },
        },
      });
      expect(notionCall.error).toBeUndefined();
      expect(called.at(-1)).toEqual({
        name: 'connector_notion__append_block',
        args: { pageId: 'pg-1', markdown: 'hello' },
      });
    } finally {
      await stdioProxy.close();
      await bridge.close();
    }
  });
});
