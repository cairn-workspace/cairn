import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { URL } from 'node:url';

export type ModelProviderFormat = 'openai' | 'anthropic' | 'gemini' | 'unknown';

export interface FakeToolCall {
  id?: string;
  name: string;
  arguments: Record<string, unknown>;
}

export interface FakeModelUsage {
  inputTokens?: number;
  outputTokens?: number;
}

export interface RecordedModelRequest {
  method: string;
  path: string;
  query: Record<string, string>;
  headers: Record<string, string>;
  body: unknown;
  rawBody: string;
  provider: ModelProviderFormat;
  receivedAt: number;
}

export interface FakeModelRule {
  match?: (req: RecordedModelRequest) => boolean;
  text?: string;
  chunks?: string[];
  toolCalls?: FakeToolCall[];
  model?: string;
  status?: number;
  errorMessage?: string;
  errorType?: string;
  errorCode?: string;
  retryAfterSeconds?: number;
  delayMs?: number;
  usage?: FakeModelUsage;
  finishReason?: string;
}

export interface FakeModelServerOptions {
  defaultReply?: FakeModelRule;
  models?: string[];
}

export interface FakeModelServer {
  url: string;
  port: number;
  requests: RecordedModelRequest[];
  enqueue(rule: FakeModelRule): void;
  reset(): void;
  close(): Promise<void>;
}

const DEFAULT_MODELS = ['gpt-4.1', 'gpt-4o-mini', 'claude-sonnet-4-20250514', 'gemini-2.5-pro'];

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalizeHeaders(req: IncomingMessage): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (typeof value === 'string') {
      out[key.toLowerCase()] = value;
    } else if (Array.isArray(value)) {
      out[key.toLowerCase()] = value.join(', ');
    }
  }
  return out;
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    if (typeof chunk === 'string') {
      chunks.push(Buffer.from(chunk, 'utf8'));
    } else if (Buffer.isBuffer(chunk)) {
      chunks.push(chunk);
    }
  }
  return Buffer.concat(chunks).toString('utf8');
}

function parseJsonSafe(raw: string): unknown {
  if (raw.trim().length === 0) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return raw;
  }
}

function randomId(prefix: string): string {
  return `${prefix}${randomBytes(8).toString('hex')}`;
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function splitIntoChunks(text: string, explicitChunks?: string[]): string[] {
  if (explicitChunks && explicitChunks.length > 0) return explicitChunks;
  if (text.length === 0) return [];
  if (text.length <= 12) return [text];
  const mid = Math.ceil(text.length / 2);
  return [text.slice(0, mid), text.slice(mid)];
}

function writeJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders?: Record<string, string>,
): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    ...extraHeaders,
  });
  res.end(body);
}

function startSse(res: ServerResponse): void {
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
  });
}

function writeSseData(res: ServerResponse, payload: unknown, eventName?: string): void {
  const data = typeof payload === 'string' ? payload : JSON.stringify(payload);
  if (eventName) res.write(`event: ${eventName}\n`);
  res.write(`data: ${data}\n\n`);
}

function sendProviderError(
  res: ServerResponse,
  provider: ModelProviderFormat,
  rule: FakeModelRule,
): void {
  const status = rule.status ?? 500;
  const retryAfter =
    rule.retryAfterSeconds !== undefined ? rule.retryAfterSeconds : status === 429 ? 1 : undefined;
  const extraHeaders: Record<string, string> = {};
  if (retryAfter !== undefined) extraHeaders['retry-after'] = String(retryAfter);

  if (provider === 'anthropic') {
    const defaultType =
      status === 400
        ? 'invalid_request_error'
        : status === 401
          ? 'authentication_error'
          : status === 429
            ? 'rate_limit_error'
            : status === 503
              ? 'overloaded_error'
              : 'api_error';
    writeJson(
      res,
      status,
      {
        type: 'error',
        error: {
          type: rule.errorType ?? defaultType,
          message: rule.errorMessage ?? `Anthropic error ${status}`,
        },
      },
      extraHeaders,
    );
    return;
  }

  if (provider === 'gemini') {
    const defaultGrpc =
      status === 400
        ? 'INVALID_ARGUMENT'
        : status === 401
          ? 'UNAUTHENTICATED'
          : status === 429
            ? 'RESOURCE_EXHAUSTED'
            : status === 503
              ? 'UNAVAILABLE'
              : 'INTERNAL';
    writeJson(
      res,
      status,
      {
        error: {
          code: status,
          message: rule.errorMessage ?? `Gemini error ${status}`,
          status: rule.errorCode ?? rule.errorType ?? defaultGrpc,
        },
      },
      extraHeaders,
    );
    return;
  }

  const defaultType =
    status === 400
      ? 'invalid_request_error'
      : status === 401
        ? 'authentication_error'
        : status === 429
          ? 'rate_limit_error'
          : 'server_error';
  const defaultCode =
    status === 400
      ? 'invalid_request'
      : status === 401
        ? 'invalid_api_key'
        : status === 429
          ? 'rate_limit_exceeded'
          : status === 503
            ? 'service_unavailable'
            : 'internal_error';
  writeJson(
    res,
    status,
    {
      error: {
        message: rule.errorMessage ?? `OpenAI error ${status}`,
        type: rule.errorType ?? defaultType,
        param: null,
        code: rule.errorCode ?? defaultCode,
      },
    },
    extraHeaders,
  );
}

function getStringField(body: unknown, key: string): string | undefined {
  if (!isRecord(body)) return undefined;
  const value = body[key];
  return typeof value === 'string' ? value : undefined;
}

function getBooleanField(body: unknown, key: string): boolean {
  if (!isRecord(body)) return false;
  return body[key] === true;
}

function resolveUsage(rule: FakeModelRule) {
  const inputTokens = rule.usage?.inputTokens ?? 12;
  const outputTokens = rule.usage?.outputTokens ?? 8;
  return { inputTokens, outputTokens, totalTokens: inputTokens + outputTokens };
}

function handleOpenAiChatCompletions(
  res: ServerResponse,
  body: unknown,
  rule: FakeModelRule,
): void {
  const model = rule.model ?? getStringField(body, 'model') ?? 'gpt-4.1';
  const stream = getBooleanField(body, 'stream');
  const created = Math.floor(Date.now() / 1000);
  const id = randomId('chatcmpl-');
  const usage = resolveUsage(rule);
  const toolCalls = rule.toolCalls ?? [];
  const hasToolCalls = toolCalls.length > 0;
  const text = rule.text ?? (hasToolCalls ? '' : 'ok');
  const finishReason = rule.finishReason ?? (hasToolCalls ? 'tool_calls' : 'stop');

  const formattedToolCalls = toolCalls.map((tc, index) => ({
    index,
    id: tc.id ?? randomId('call_'),
    type: 'function' as const,
    function: {
      name: tc.name,
      arguments: JSON.stringify(tc.arguments),
    },
  }));

  if (!stream) {
    const message: Record<string, unknown> = {
      role: 'assistant',
      content: text.length > 0 ? text : hasToolCalls ? null : '',
    };
    if (hasToolCalls) {
      message.tool_calls = formattedToolCalls.map(({ id: callId, type, function: fn }) => ({
        id: callId,
        type,
        function: fn,
      }));
    }
    writeJson(res, 200, {
      id,
      object: 'chat.completion',
      created,
      model,
      choices: [{ index: 0, message, finish_reason: finishReason }],
      usage: {
        prompt_tokens: usage.inputTokens,
        completion_tokens: usage.outputTokens,
        total_tokens: usage.totalTokens,
      },
    });
    return;
  }

  startSse(res);
  writeSseData(res, {
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
  });
  for (const chunk of splitIntoChunks(text, rule.chunks)) {
    writeSseData(res, {
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [{ index: 0, delta: { content: chunk }, finish_reason: null }],
    });
  }
  for (const tc of formattedToolCalls) {
    writeSseData(res, {
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [{ index: 0, delta: { tool_calls: [tc] }, finish_reason: null }],
    });
  }
  writeSseData(res, {
    id,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{ index: 0, delta: {}, finish_reason: finishReason }],
  });
  writeSseData(res, '[DONE]');
  res.end();
}

function handleOpenAiResponses(res: ServerResponse, body: unknown, rule: FakeModelRule): void {
  const model = rule.model ?? getStringField(body, 'model') ?? 'gpt-4.1';
  const stream = getBooleanField(body, 'stream');
  const createdAt = Math.floor(Date.now() / 1000);
  const responseId = randomId('resp_');
  const usage = resolveUsage(rule);
  const toolCalls = rule.toolCalls ?? [];
  const hasToolCalls = toolCalls.length > 0;
  const text = rule.text ?? (hasToolCalls ? '' : 'ok');

  const output: Record<string, unknown>[] = [];
  const messageItemId = randomId('msg_');

  if (text.length > 0 || !hasToolCalls) {
    output.push({
      id: messageItemId,
      type: 'message',
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text, annotations: [] }],
    });
  }

  const functionCallItems = toolCalls.map((tc) => ({
    id: randomId('fc_'),
    type: 'function_call',
    status: 'completed',
    call_id: tc.id ?? randomId('call_'),
    name: tc.name,
    arguments: JSON.stringify(tc.arguments),
  }));
  for (const item of functionCallItems) output.push(item);

  const fullResponse = {
    id: responseId,
    object: 'response',
    created_at: createdAt,
    status: 'completed',
    model,
    output,
    output_text: text,
    usage: {
      input_tokens: usage.inputTokens,
      output_tokens: usage.outputTokens,
      total_tokens: usage.totalTokens,
    },
  };

  if (!stream) {
    writeJson(res, 200, fullResponse);
    return;
  }

  startSse(res);
  writeSseData(
    res,
    {
      type: 'response.created',
      response: {
        id: responseId,
        object: 'response',
        created_at: createdAt,
        status: 'in_progress',
        model,
        output: [],
      },
    },
    'response.created',
  );

  let outputIndex = 0;
  if (text.length > 0 || !hasToolCalls) {
    for (const chunk of splitIntoChunks(text, rule.chunks)) {
      writeSseData(
        res,
        {
          type: 'response.output_text.delta',
          item_id: messageItemId,
          output_index: outputIndex,
          content_index: 0,
          delta: chunk,
        },
        'response.output_text.delta',
      );
    }
    writeSseData(
      res,
      {
        type: 'response.output_text.done',
        item_id: messageItemId,
        output_index: outputIndex,
        content_index: 0,
        text,
      },
      'response.output_text.done',
    );
    outputIndex += 1;
  }

  for (const fc of functionCallItems) {
    writeSseData(
      res,
      {
        type: 'response.function_call_arguments.done',
        item_id: fc.id,
        output_index: outputIndex,
        arguments: fc.arguments,
      },
      'response.function_call_arguments.done',
    );
    outputIndex += 1;
  }

  writeSseData(res, { type: 'response.completed', response: fullResponse }, 'response.completed');
  res.end();
}

function handleAnthropicMessages(res: ServerResponse, body: unknown, rule: FakeModelRule): void {
  const model = rule.model ?? getStringField(body, 'model') ?? 'claude-sonnet-4-20250514';
  const stream = getBooleanField(body, 'stream');
  const id = randomId('msg_');
  const usage = resolveUsage(rule);
  const toolCalls = rule.toolCalls ?? [];
  const hasToolCalls = toolCalls.length > 0;
  const text = rule.text ?? (hasToolCalls ? '' : 'ok');
  const stopReason = rule.finishReason ?? (hasToolCalls ? 'tool_use' : 'end_turn');

  const contentBlocks: Array<
    | { type: 'text'; text: string }
    | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> }
  > = [];
  if (text.length > 0 || !hasToolCalls) contentBlocks.push({ type: 'text', text });
  for (const tc of toolCalls) {
    contentBlocks.push({
      type: 'tool_use',
      id: tc.id ?? randomId('toolu_'),
      name: tc.name,
      input: tc.arguments,
    });
  }

  if (!stream) {
    writeJson(res, 200, {
      id,
      type: 'message',
      role: 'assistant',
      model,
      content: contentBlocks,
      stop_reason: stopReason,
      stop_sequence: null,
      usage: { input_tokens: usage.inputTokens, output_tokens: usage.outputTokens },
    });
    return;
  }

  startSse(res);
  writeSseData(
    res,
    {
      type: 'message_start',
      message: {
        id,
        type: 'message',
        role: 'assistant',
        model,
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: usage.inputTokens, output_tokens: 0 },
      },
    },
    'message_start',
  );

  for (let index = 0; index < contentBlocks.length; index += 1) {
    const block = contentBlocks[index];
    if (!block) continue;
    if (block.type === 'text') {
      writeSseData(
        res,
        { type: 'content_block_start', index, content_block: { type: 'text', text: '' } },
        'content_block_start',
      );
      for (const chunk of splitIntoChunks(block.text, rule.chunks)) {
        writeSseData(
          res,
          { type: 'content_block_delta', index, delta: { type: 'text_delta', text: chunk } },
          'content_block_delta',
        );
      }
      writeSseData(res, { type: 'content_block_stop', index }, 'content_block_stop');
    } else {
      writeSseData(
        res,
        {
          type: 'content_block_start',
          index,
          content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} },
        },
        'content_block_start',
      );
      writeSseData(
        res,
        {
          type: 'content_block_delta',
          index,
          delta: { type: 'input_json_delta', partial_json: JSON.stringify(block.input) },
        },
        'content_block_delta',
      );
      writeSseData(res, { type: 'content_block_stop', index }, 'content_block_stop');
    }
  }

  writeSseData(
    res,
    {
      type: 'message_delta',
      delta: { stop_reason: stopReason, stop_sequence: null },
      usage: { output_tokens: usage.outputTokens },
    },
    'message_delta',
  );
  writeSseData(res, { type: 'message_stop' }, 'message_stop');
  res.end();
}

function handleGeminiGenerate(
  res: ServerResponse,
  modelFromPath: string,
  streaming: boolean,
  rule: FakeModelRule,
): void {
  const modelVersion = rule.model ?? modelFromPath;
  const usage = resolveUsage(rule);
  const toolCalls = rule.toolCalls ?? [];
  const hasToolCalls = toolCalls.length > 0;
  const text = rule.text ?? (hasToolCalls ? '' : 'ok');
  const finishReason = rule.finishReason ?? 'STOP';

  const usageMetadata = {
    promptTokenCount: usage.inputTokens,
    candidatesTokenCount: usage.outputTokens,
    totalTokenCount: usage.totalTokens,
  };

  const parts: Array<
    { text: string } | { functionCall: { name: string; args: Record<string, unknown> } }
  > = [];
  if (text.length > 0 || !hasToolCalls) parts.push({ text });
  for (const tc of toolCalls) {
    parts.push({ functionCall: { name: tc.name, args: tc.arguments } });
  }

  if (!streaming) {
    writeJson(res, 200, {
      candidates: [{ content: { role: 'model', parts }, finishReason, index: 0 }],
      usageMetadata,
      modelVersion,
    });
    return;
  }

  startSse(res);
  const textChunks = splitIntoChunks(text, rule.chunks);
  const fnParts = toolCalls.map((tc) => ({
    functionCall: { name: tc.name, args: tc.arguments },
  }));

  for (let i = 0; i < textChunks.length; i += 1) {
    const chunk = textChunks[i];
    if (chunk === undefined) continue;
    const isFinal = i === textChunks.length - 1 && fnParts.length === 0;
    writeSseData(res, {
      candidates: [
        {
          content: { role: 'model', parts: [{ text: chunk }] },
          ...(isFinal ? { finishReason } : {}),
          index: 0,
        },
      ],
      ...(isFinal ? { usageMetadata } : {}),
      modelVersion,
    });
  }

  if (fnParts.length > 0 || textChunks.length === 0) {
    writeSseData(res, {
      candidates: [
        {
          content: {
            role: 'model',
            parts: fnParts.length > 0 ? fnParts : [{ text: '' }],
          },
          finishReason,
          index: 0,
        },
      ],
      usageMetadata,
      modelVersion,
    });
  }
  res.end();
}

function detectProvider(pathname: string): ModelProviderFormat {
  if (
    pathname === '/v1/chat/completions' ||
    pathname === '/v1/responses' ||
    pathname === '/v1/models'
  ) {
    return 'openai';
  }
  if (pathname === '/v1/messages') return 'anthropic';
  if (/^\/v1beta\/models\/[^/:]+:(generateContent|streamGenerateContent)$/.test(pathname)) {
    return 'gemini';
  }
  return 'unknown';
}

export async function startFakeModelServer(
  options: FakeModelServerOptions = {},
): Promise<FakeModelServer> {
  const queue: FakeModelRule[] = [];
  const requests: RecordedModelRequest[] = [];
  const defaultReply: FakeModelRule = options.defaultReply ?? { text: 'ok' };
  const models = options.models ?? DEFAULT_MODELS;

  const consumeRule = (recorded: RecordedModelRequest): FakeModelRule => {
    for (let i = 0; i < queue.length; i += 1) {
      const candidate = queue[i];
      if (!candidate) continue;
      if (!candidate.match || candidate.match(recorded)) {
        queue.splice(i, 1);
        return candidate;
      }
    }
    return defaultReply;
  };

  const server: Server = createServer(async (req, res) => {
    const parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    const pathname = parsedUrl.pathname;
    const method = (req.method ?? 'GET').toUpperCase();
    const rawBody = method === 'GET' || method === 'HEAD' ? '' : await readBody(req);
    const body = parseJsonSafe(rawBody);
    const provider = detectProvider(pathname);
    const query: Record<string, string> = {};
    for (const [k, v] of parsedUrl.searchParams.entries()) query[k] = v;

    const recorded: RecordedModelRequest = {
      method,
      path: pathname,
      query,
      headers: normalizeHeaders(req),
      body,
      rawBody,
      provider,
      receivedAt: Date.now(),
    };
    requests.push(recorded);

    if (method === 'GET' && pathname === '/v1/models') {
      const created = Math.floor(Date.now() / 1000);
      writeJson(res, 200, {
        object: 'list',
        data: models.map((id) => ({ id, object: 'model', created, owned_by: 'cairn-fake' })),
      });
      return;
    }

    const rule = consumeRule(recorded);
    if (rule.delayMs && rule.delayMs > 0) await sleep(rule.delayMs);

    const status = rule.status ?? 200;
    if (status >= 400) {
      sendProviderError(res, provider, rule);
      return;
    }

    if (method === 'POST' && pathname === '/v1/chat/completions') {
      handleOpenAiChatCompletions(res, body, rule);
      return;
    }
    if (method === 'POST' && pathname === '/v1/responses') {
      handleOpenAiResponses(res, body, rule);
      return;
    }
    if (method === 'POST' && pathname === '/v1/messages') {
      handleAnthropicMessages(res, body, rule);
      return;
    }
    const geminiMatch = /^\/v1beta\/models\/([^/:]+):(generateContent|streamGenerateContent)$/.exec(
      pathname,
    );
    if (method === 'POST' && geminiMatch) {
      const modelId = geminiMatch[1] ?? 'gemini-2.5-pro';
      const streaming = geminiMatch[2] === 'streamGenerateContent';
      handleGeminiGenerate(res, modelId, streaming, rule);
      return;
    }

    writeJson(res, 404, { error: { message: `Unknown fake model route: ${method} ${pathname}` } });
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
    requests,
    enqueue(rule: FakeModelRule) {
      queue.push(rule);
    },
    reset() {
      queue.length = 0;
      requests.length = 0;
    },
    close() {
      return new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      });
    },
  };
}
