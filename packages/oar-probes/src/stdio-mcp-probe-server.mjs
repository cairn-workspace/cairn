import { McpServer } from '@modelcontextprotocol/server';
import { StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { z } from 'zod';

const server = new McpServer({ name: 'cairn-stdio-probe', version: '0.1.0' });
server.registerTool(
  'probe_echo',
  {
    description: 'Echo probe text',
    inputSchema: { text: z.string() },
  },
  ({ text }) => ({ content: [{ type: 'text', text: `echo:${text}` }] }),
);
await server.connect(new StdioServerTransport());
