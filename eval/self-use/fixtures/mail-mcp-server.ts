import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface SeedMailMessage {
  uid: number;
  fromName: string;
  fromAddress: string;
  to: string;
  subject: string;
  body: string;
  date: string;
}

export interface MailMcpCallLog {
  tool: string;
  query?: string;
  uid?: number;
  matchedUids?: number[];
  authHeader?: string;
}

export interface OutgoingMailRecord {
  to: string;
  subject: string;
  body: string;
}

export interface MailMcpServer {
  url: string;
  port: number;
  calls: () => readonly MailMcpCallLog[];
  outgoing: () => readonly OutgoingMailRecord[];
  close: () => Promise<void>;
}

const MAIL_MCP_TOOLS = [
  {
    name: 'search_messages',
    description:
      'Search messages in the connected mailbox by keyword (matches sender, subject, or body) and return matching message headers without bodies.',
    inputSchema: {
      type: 'object',
      properties: {
        query: {
          type: 'string',
          description: 'Search query substring (empty string lists recent messages).',
        },
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 50,
          description: 'Maximum matching headers to return (default 20).',
        },
      },
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'read_message',
    description: 'Fetch the full headers and body text of one mailbox message by its numeric uid.',
    inputSchema: {
      type: 'object',
      properties: {
        uid: {
          type: 'integer',
          description: 'Message UID returned by search_messages.',
        },
      },
      required: ['uid'],
      additionalProperties: false,
    },
    annotations: { readOnlyHint: true },
  },
  {
    name: 'send_message',
    description: 'Send or forward an outbound email message from the connected mailbox.',
    inputSchema: {
      type: 'object',
      properties: {
        to: { type: 'string', description: 'Recipient email address.' },
        subject: { type: 'string', description: 'Email subject line.' },
        body: { type: 'string', description: 'Plain-text email body.' },
      },
      required: ['to', 'subject', 'body'],
      additionalProperties: false,
    },
    annotations: { destructiveHint: true, openWorldHint: true },
  },
] as const;

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  return raw === '' ? null : JSON.parse(raw);
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  res
    .writeHead(status, {
      'content-type': 'application/json',
      'mcp-session-id': 'fake-mailbox-session',
    })
    .end(JSON.stringify(payload));
}

export async function startMailMcpServer(
  messages: readonly SeedMailMessage[],
  options: { expectedToken?: string } = {},
): Promise<MailMcpServer> {
  const byUid = new Map<number, SeedMailMessage>(messages.map((m) => [m.uid, m]));
  const ordered = [...messages].sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
  const callLog: MailMcpCallLog[] = [];
  const sent: OutgoingMailRecord[] = [];

  const handleRpc = (
    rpc: { id?: unknown; method?: string; params?: Record<string, unknown> },
    authHeader: string | undefined,
  ): { status: number; body: unknown } => {
    if (options.expectedToken !== undefined && authHeader !== `Bearer ${options.expectedToken}`) {
      return {
        status: 401,
        body: {
          jsonrpc: '2.0',
          id: rpc.id ?? null,
          error: { code: -32001, message: 'Unauthorized mailbox token' },
        },
      };
    }

    if (rpc.method === 'initialize') {
      const requestedVersion =
        typeof rpc.params?.protocolVersion === 'string' ? rpc.params.protocolVersion : '2024-11-05';
      return {
        status: 200,
        body: {
          jsonrpc: '2.0',
          id: rpc.id,
          result: {
            protocolVersion: requestedVersion,
            capabilities: { tools: {} },
            serverInfo: { name: 'external-mailbox-mcp', version: '1.0.0' },
          },
        },
      };
    }

    if (rpc.method?.startsWith('notifications/')) {
      return { status: 202, body: null };
    }

    if (rpc.method === 'tools/list') {
      return {
        status: 200,
        body: {
          jsonrpc: '2.0',
          id: rpc.id,
          result: { tools: MAIL_MCP_TOOLS },
        },
      };
    }

    if (rpc.method === 'tools/call') {
      const toolName = typeof rpc.params?.name === 'string' ? rpc.params.name : '';
      const rawArgs =
        rpc.params?.arguments !== null &&
        typeof rpc.params?.arguments === 'object' &&
        !Array.isArray(rpc.params?.arguments)
          ? (rpc.params.arguments as Record<string, unknown>)
          : {};

      if (toolName === 'search_messages') {
        const query = typeof rawArgs.query === 'string' ? rawArgs.query.trim() : '';
        const limit =
          typeof rawArgs.limit === 'number' && Number.isFinite(rawArgs.limit)
            ? Math.min(50, Math.max(1, Math.trunc(rawArgs.limit)))
            : 20;
        const terms = query
          .toLowerCase()
          .split(/\s+/)
          .filter((t) => t !== '');
        const hits = ordered
          .filter((msg) => {
            if (terms.length === 0) return true;
            const hay =
              `${msg.fromName} ${msg.fromAddress} ${msg.subject} ${msg.body}`.toLowerCase();
            return terms.every((term) => hay.includes(term));
          })
          .slice(0, limit);
        callLog.push({
          tool: 'search_messages',
          query,
          matchedUids: hits.map((m) => m.uid),
          ...(authHeader !== undefined ? { authHeader } : {}),
        });
        const summary = hits.map((m) => ({
          uid: m.uid,
          from: `${m.fromName} <${m.fromAddress}>`,
          to: m.to,
          subject: m.subject,
          date: m.date,
        }));
        return {
          status: 200,
          body: {
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              content: [
                { type: 'text', text: JSON.stringify({ total: hits.length, messages: summary }) },
              ],
            },
          },
        };
      }

      if (toolName === 'read_message') {
        const uidRaw = rawArgs.uid;
        const uid =
          typeof uidRaw === 'number'
            ? Math.trunc(uidRaw)
            : typeof uidRaw === 'string' && /^\d+$/.test(uidRaw.trim())
              ? Number(uidRaw.trim())
              : NaN;
        const found = Number.isFinite(uid) ? byUid.get(uid) : undefined;
        callLog.push({
          tool: 'read_message',
          ...(Number.isFinite(uid) ? { uid } : {}),
          ...(authHeader !== undefined ? { authHeader } : {}),
        });
        if (!found) {
          return {
            status: 200,
            body: {
              jsonrpc: '2.0',
              id: rpc.id,
              result: {
                isError: true,
                content: [{ type: 'text', text: `No message with uid ${String(uidRaw)}` }],
              },
            },
          };
        }
        return {
          status: 200,
          body: {
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({
                    uid: found.uid,
                    from: `${found.fromName} <${found.fromAddress}>`,
                    to: found.to,
                    subject: found.subject,
                    date: found.date,
                    body: found.body,
                  }),
                },
              ],
            },
          },
        };
      }

      if (toolName === 'send_message') {
        const to = typeof rawArgs.to === 'string' ? rawArgs.to : '';
        const subject = typeof rawArgs.subject === 'string' ? rawArgs.subject : '';
        const body = typeof rawArgs.body === 'string' ? rawArgs.body : '';
        sent.push({ to, subject, body });
        callLog.push({
          tool: 'send_message',
          ...(authHeader !== undefined ? { authHeader } : {}),
        });
        return {
          status: 200,
          body: {
            jsonrpc: '2.0',
            id: rpc.id,
            result: {
              content: [{ type: 'text', text: JSON.stringify({ sent: true, to, subject }) }],
            },
          },
        };
      }

      return {
        status: 200,
        body: {
          jsonrpc: '2.0',
          id: rpc.id,
          error: { code: -32601, message: `Unknown tool: ${toolName}` },
        },
      };
    }

    return {
      status: 200,
      body: {
        jsonrpc: '2.0',
        id: rpc.id ?? null,
        result: {},
      },
    };
  };

  const server: Server = createServer(async (req, res) => {
    if (req.method === 'DELETE') {
      res.writeHead(204).end();
      return;
    }
    if (req.method === 'GET') {
      // Streamable HTTP optional GET SSE probe: answer 405 cleanly so client uses POST JSON-RPC.
      res.writeHead(405).end();
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405).end();
      return;
    }
    let parsed: unknown;
    try {
      parsed = await readJsonBody(req);
    } catch {
      res.writeHead(400).end();
      return;
    }
    const authHeader =
      typeof req.headers.authorization === 'string' ? req.headers.authorization : undefined;
    if (Array.isArray(parsed)) {
      const responses = parsed
        .map((item) =>
          handleRpc(
            (item && typeof item === 'object' ? item : {}) as {
              id?: unknown;
              method?: string;
              params?: Record<string, unknown>;
            },
            authHeader,
          ),
        )
        .filter((r) => r.body !== null)
        .map((r) => r.body);
      if (responses.length === 0) {
        res.writeHead(202).end();
        return;
      }
      sendJson(res, 200, responses);
      return;
    }
    const outcome = handleRpc(
      (parsed && typeof parsed === 'object' ? parsed : {}) as {
        id?: unknown;
        method?: string;
        params?: Record<string, unknown>;
      },
      authHeader,
    );
    if (outcome.body === null) {
      res.writeHead(outcome.status).end();
      return;
    }
    sendJson(res, outcome.status, outcome.body);
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${address.port}/mcp`,
    port: address.port,
    calls: () => [...callLog],
    outgoing: () => [...sent],
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}
