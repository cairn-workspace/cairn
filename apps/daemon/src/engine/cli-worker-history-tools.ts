import { MACHINE_API_ROUTES, TOOL_NAMES } from '@cairn/shared';
import type { HostToolDefinition } from './oar/mcp.js';

export interface WorkerHistoryPostTransport {
  post<T>(path: string, body: unknown): Promise<T>;
}

export function createWorkerHistoryHostTools(
  transport: WorkerHistoryPostTransport,
  sessionBinding: () => { sessionId: string; runEpoch: number },
): HostToolDefinition[] {
  return [
    {
      name: TOOL_NAMES.searchHistory,
      alwaysLoad: true,
      annotations: { readOnlyHint: true },
      description:
        'Search earlier turns and tool outputs from this worker session transcript (including pre-compaction history). Returns redacted snippets with seq numbers and preCompaction flags; pass seq values to read_history to inspect full entries.',
      inputSchema: {
        type: 'object',
        properties: {
          query: { type: 'string', minLength: 1, maxLength: 1000 },
          limit: { type: 'integer', minimum: 1, maximum: 50 },
          beforeSeq: { type: 'integer', minimum: 1 },
          kinds: {
            type: 'array',
            items: {
              type: 'string',
              enum: [
                'lifecycle',
                'user',
                'assistant',
                'thinking',
                'tool',
                'question',
                'approval',
                'usage',
                'error',
                'checkpoint',
                'raw',
              ],
            },
            minItems: 1,
            maxItems: 11,
          },
        },
        required: ['query'],
        additionalProperties: false,
      },
      invoke: async (args) => {
        const query = typeof args.query === 'string' ? args.query.trim() : '';
        if (!query) throw new Error('search_history requires a non-empty query');
        const result = await transport.post<Record<string, unknown>>(
          MACHINE_API_ROUTES.oarHistorySearch,
          {
            ...sessionBinding(),
            query,
            ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
            ...(typeof args.beforeSeq === 'number' ? { beforeSeq: args.beforeSeq } : {}),
            ...(Array.isArray(args.kinds) ? { kinds: args.kinds } : {}),
          },
        );
        return JSON.stringify(result);
      },
    },
    {
      name: TOOL_NAMES.readHistory,
      alwaysLoad: true,
      annotations: { readOnlyHint: true },
      description:
        'Read full redacted transcript entries from this worker session by seq numbers (from search_history) or walk older entries using beforeSeq. Supports offset and maxChars pagination for large outputs.',
      inputSchema: {
        type: 'object',
        properties: {
          seqs: {
            type: 'array',
            items: { type: 'integer', minimum: 1 },
            minItems: 1,
            maxItems: 20,
          },
          beforeSeq: { type: 'integer', minimum: 1 },
          limit: { type: 'integer', minimum: 1, maximum: 20 },
          offset: { type: 'integer', minimum: 0 },
          maxChars: { type: 'integer', minimum: 1, maximum: 20_000 },
        },
        additionalProperties: false,
      },
      invoke: async (args) => {
        const seqs = Array.isArray(args.seqs) ? args.seqs : undefined;
        const beforeSeq = typeof args.beforeSeq === 'number' ? args.beforeSeq : undefined;
        if (seqs === undefined && beforeSeq === undefined) {
          throw new Error('read_history requires seqs or beforeSeq');
        }
        const result = await transport.post<Record<string, unknown>>(
          MACHINE_API_ROUTES.oarHistoryRead,
          {
            ...sessionBinding(),
            ...(seqs !== undefined ? { seqs } : {}),
            ...(beforeSeq !== undefined ? { beforeSeq } : {}),
            ...(typeof args.limit === 'number' ? { limit: args.limit } : {}),
            ...(typeof args.offset === 'number' ? { offset: args.offset } : {}),
            ...(typeof args.maxChars === 'number' ? { maxChars: args.maxChars } : {}),
          },
        );
        return JSON.stringify(result);
      },
    },
  ];
}
