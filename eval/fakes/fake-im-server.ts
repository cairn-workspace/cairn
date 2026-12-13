import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { URL } from 'node:url';

export interface FakeImMessage {
  id: string;
  direction: 'outbound' | 'inbound';
  channel: string;
  to?: string;
  from?: string;
  text: string;
  timestamp: number;
}

export interface FakeImServerOptions {
  authToken?: string;
}

export interface FakeImServer {
  url: string;
  port: number;
  authToken: string;
  messages: FakeImMessage[];
  reset(): void;
  close(): Promise<void>;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    if (typeof chunk === 'string') chunks.push(Buffer.from(chunk, 'utf8'));
    else if (Buffer.isBuffer(chunk)) chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function writeJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
  });
  res.end(body);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export async function startFakeImServer(options: FakeImServerOptions = {}): Promise<FakeImServer> {
  const authToken = options.authToken ?? `fake-im-token-${randomBytes(6).toString('hex')}`;
  const messages: FakeImMessage[] = [];

  const checkAuth = (req: IncomingMessage): boolean => {
    const header = String(req.headers.authorization ?? '');
    return header === `Bearer ${authToken}`;
  };

  const server: Server = createServer(async (req, res) => {
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;
    const method = (req.method ?? 'GET').toUpperCase();

    if (method === 'GET' && pathname === '/im/health') {
      writeJson(res, 200, { ok: true, messageCount: messages.length });
      return;
    }

    if (!checkAuth(req)) {
      writeJson(res, 401, { ok: false, error: 'unauthorized' });
      return;
    }

    if (method === 'GET' && pathname === '/im/messages') {
      writeJson(res, 200, { ok: true, messages });
      return;
    }

    if (method === 'POST' && (pathname === '/im/send' || pathname === '/im/webhook/simulate')) {
      const raw = await readBody(req);
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        writeJson(res, 400, { ok: false, error: 'invalid_json' });
        return;
      }
      if (!isRecord(parsed) || typeof parsed.text !== 'string' || parsed.text.length === 0) {
        writeJson(res, 400, { ok: false, error: 'text_required' });
        return;
      }
      const msg: FakeImMessage = {
        id: `im_${randomBytes(6).toString('hex')}`,
        direction: pathname === '/im/send' ? 'outbound' : 'inbound',
        channel: typeof parsed.channel === 'string' ? parsed.channel : 'wechat',
        to: typeof parsed.to === 'string' ? parsed.to : undefined,
        from: typeof parsed.from === 'string' ? parsed.from : undefined,
        text: parsed.text,
        timestamp: Date.now(),
      };
      messages.push(msg);
      writeJson(res, 200, { ok: true, message: msg });
      return;
    }

    writeJson(res, 404, { ok: false, error: 'not_found' });
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });

  const addr = server.address();
  const port = typeof addr === 'object' && addr !== null ? addr.port : 0;

  return {
    url: `http://127.0.0.1:${port}`,
    port,
    authToken,
    messages,
    reset() {
      messages.length = 0;
    },
    close() {
      return new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
