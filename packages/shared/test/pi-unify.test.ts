import { describe, expect, test } from 'vitest';
import {
  accumulateModelUsage,
  argumentsErrorText,
  boundRequestImages,
  boundToolResultTextContent,
  contextHasImages,
  ensureModelImageInput,
  extractTextBlocks,
  extractThinkingBlocks,
  failedAssistantMessage,
  findCatalogModel,
  findCatalogModelCost,
  mergeProviderCompat,
  observationInputMessages,
  orderedCostProviders,
  type PiCatalogSource,
  parseImageToolPayload,
  protocolCompatFlip,
  repairToolCallArguments,
  replaceContextImages,
  resolveModelFieldDefaults,
  retriedAssistantStream,
  sharedPrefixLength,
  TOOL_OUTPUT_MAX_BYTES,
  thrownErrorText,
  toPiImages,
  zeroPiUsage,
} from '../src/index.js';

describe('pi-runtime helpers', () => {
  test('zeroPiUsage returns independent zeroed usage objects', () => {
    const a = zeroPiUsage();
    const b = zeroPiUsage();
    expect(a).toEqual({
      input: 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0,
      totalTokens: 0,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
    });
    expect(a).not.toBe(b);
  });

  test('failedAssistantMessage constructs normalized assistant error payload', () => {
    const msg = failedAssistantMessage(
      { api: 'anthropic-messages', provider: 'anthropic', id: 'claude-sonnet-5-5' },
      new Error('upstream failed'),
      12345,
    );
    expect(msg).toEqual({
      role: 'assistant',
      content: [],
      api: 'anthropic-messages',
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      usage: zeroPiUsage(),
      stopReason: 'error',
      errorMessage: 'Error: upstream failed',
      timestamp: 12345,
    });
  });

  test('accumulateModelUsage adds token and cost deltas while preserving prior cost', () => {
    const first = accumulateModelUsage(undefined, 'gw/m1', {
      input: 10,
      output: 5,
      cacheRead: 2,
      cacheWrite: 1,
      cost: { input: 0.1, output: 0.2, total: 0.3 },
    });
    const second = accumulateModelUsage(first, 'gw/m1', { input: 3, output: 4 });
    expect(second).toEqual({
      model: 'gw/m1',
      input: 13,
      output: 9,
      cacheRead: 2,
      cacheWrite: 1,
      cost: { input: 0.1, output: 0.2, cacheRead: 0, cacheWrite: 0, total: 0.3 },
    });
    expect('cacheWrite1h' in second).toBe(false);

    const longFirst = accumulateModelUsage(undefined, 'anthropic/m1', {
      cacheWrite: 100,
      cacheWrite1h: 100,
    });
    const longSecond = accumulateModelUsage(longFirst, 'anthropic/m1', {
      cacheWrite: 40,
      cacheWrite1h: 40,
    });
    expect(longSecond.cacheWrite1h).toBe(140);
  });

  test('extractTextBlocks and extractThinkingBlocks extract matching blocks cleanly', () => {
    expect(extractTextBlocks('  hello  ')).toBe('hello');
    expect(
      extractTextBlocks([
        { type: 'thinking', thinking: 'hmm' },
        { type: 'text', text: 'first' },
        { type: 'text', text: 'second' },
      ]),
    ).toBe('first\nsecond');
    expect(
      extractThinkingBlocks([
        { type: 'thinking', thinking: 'step 1' },
        { type: 'text', text: 'out' },
        { type: 'thinking', thinking: 'step 2' },
      ]),
    ).toBe('step 1\nstep 2');
  });

  test('thrownErrorText handles Error, blank Error, and non-Error values', () => {
    expect(thrownErrorText(new Error('boom'))).toBe('boom');
    expect(thrownErrorText(new TypeError('   '))).toBe('TypeError');
    expect(thrownErrorText(Object.create(null))).toBe('[object Object]');
  });

  test('protocolCompatFlip and mergeProviderCompat handle relay compatibility flags', () => {
    expect(protocolCompatFlip('400: Model does not support this protocol')).toEqual({
      maxTokensField: 'max_tokens',
      supportsStore: false,
    });
    expect(protocolCompatFlip('Unsupported parameter: max_completion_tokens')).toEqual({
      maxTokensField: 'max_tokens',
    });
    expect(protocolCompatFlip('Unsupported parameter: store')).toEqual({ supportsStore: false });
    expect(protocolCompatFlip('unrelated')).toBeNull();
    expect(mergeProviderCompat(undefined, undefined)).toBeUndefined();
    expect(mergeProviderCompat({ maxTokensField: 'max_tokens' }, { supportsStore: false })).toEqual(
      { maxTokensField: 'max_tokens', supportsStore: false },
    );
  });

  test('observationInputMessages normalizes system entries with callback', () => {
    const out = observationInputMessages(
      [
        { role: 'system', content: 'base', sections: { a: 'extra' } },
        { role: 'user', content: [{ type: 'text', text: 'hi' }] },
      ],
      (msg) => `${String(msg.content)}+${(msg as { sections?: { a: string } }).sections?.a}`,
    );
    expect(out).toEqual([
      { role: 'system', content: 'base+extra' },
      { role: 'user', content: [{ type: 'text', text: 'hi' }] },
    ]);
  });
});

describe('pi-images helpers', () => {
  test('toPiImages and ensureModelImageInput normalize image capability and blocks', () => {
    expect(toPiImages([{ data: 'abc', mimeType: 'image/png' }])).toEqual([
      { type: 'image', data: 'abc', mimeType: 'image/png' },
    ]);
    const model = { input: ['text'] as ('text' | 'image')[] };
    ensureModelImageInput(model);
    ensureModelImageInput(model);
    expect(model.input).toEqual(['text', 'image']);
  });

  test('contextHasImages and replaceContextImages detect and strip images on non-assistant turns', () => {
    const messages = [
      { role: 'user', content: [{ type: 'image', data: 'a', mimeType: 'image/png' }] },
      { role: 'assistant', content: [{ type: 'image', data: 'b', mimeType: 'image/png' }] },
    ];
    expect(contextHasImages(messages)).toBe(true);
    const stripped = replaceContextImages(messages);
    expect(stripped[0]?.content).toEqual([
      { type: 'text', text: 'screenshot omitted: this model did not accept images' },
    ]);
    expect(stripped[1]?.content).toEqual(messages[1]?.content);
  });

  test('boundRequestImages keeps newest images within count and byte caps', () => {
    const allowed = new Set(['image/png']);
    const messages = [
      { role: 'user', content: [{ type: 'image', data: '12345', mimeType: 'image/png' }] },
      { role: 'toolResult', content: [{ type: 'image', data: '1234', mimeType: 'image/png' }] },
    ];
    const bounded = boundRequestImages(messages, {
      allowedMimeTypes: allowed,
      maxBytes: 6,
      maxImages: 2,
      omittedText: '[omitted]',
    });
    expect(bounded[0]?.content).toEqual([{ type: 'text', text: '[omitted]' }]);
    expect(bounded[1]?.content).toEqual([{ type: 'image', data: '1234', mimeType: 'image/png' }]);
  });

  test('parseImageToolPayload parses valid base64 image JSON with optional reminder', () => {
    const raw = `${JSON.stringify({
      id: 'att-1',
      fileName: 'shot.png',
      mimeType: 'image/png',
      sizeBytes: 3,
      encoding: 'base64',
      content: 'abc',
      attachmentToken: 'tok-1',
    })}\n\n<system_reminder>keep going</system_reminder>`;
    expect(
      parseImageToolPayload(raw, {
        extractReminder: true,
        allowedMimeTypes: ['image/png'],
      }),
    ).toEqual({
      id: 'att-1',
      fileName: 'shot.png',
      mimeType: 'image/png',
      sizeBytes: 3,
      content: 'abc',
      attachmentToken: 'tok-1',
      reminder: '<system_reminder>keep going</system_reminder>',
    });
    expect(
      parseImageToolPayload(
        JSON.stringify({ mimeType: 'text/plain', encoding: 'base64', content: 'a' }),
      ),
    ).toBeNull();
  });
});

describe('pi-catalog helpers', () => {
  const source: PiCatalogSource<{
    id: string;
    api: string;
    reasoning: boolean;
    cost: { input: number; output: number; cacheRead: number; cacheWrite: number };
    contextWindow: number;
    maxTokens: number;
    input: ('text' | 'image')[];
  }> = {
    builtinProviders: ['anthropic', 'openrouter', 'zai'],
    modelsOf: (id) => {
      if (id === 'anthropic') {
        return [
          {
            id: 'claude-opus-5-5',
            api: 'anthropic-messages',
            reasoning: true,
            cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6 },
            contextWindow: 1_000_000,
            maxTokens: 64_000,
            input: ['text', 'image'],
          },
        ];
      }
      if (id === 'zai') {
        return [
          {
            id: 'glm-5.3',
            api: 'openai-completions',
            reasoning: true,
            cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
            contextWindow: 200_000,
            maxTokens: 16_384,
            input: ['text'],
          },
        ];
      }
      return [];
    },
  };

  test('findCatalogModel resolves aliased providers and prefixed custom gateway model ids', () => {
    expect(
      findCatalogModel(source, {
        providerId: 'z-ai',
        modelId: 'glm-5.3',
        api: 'openai-completions',
      })?.id,
    ).toBe('glm-5.3');
    expect(
      findCatalogModel(source, {
        providerId: 'custom-gateway',
        modelId: 'anthropic/claude-opus-5-5',
        api: 'anthropic-messages',
      })?.id,
    ).toBe('claude-opus-5-5');
  });

  test('orderedCostProviders prioritizes canonical providers before aggregators', () => {
    expect(orderedCostProviders(['openrouter', 'anthropic', 'zai'])).toEqual([
      'anthropic',
      'zai',
      'openrouter',
    ]);
    expect(findCatalogModelCost(source, 'custom-gw', 'anthropic/claude-opus-5-5')).toEqual({
      input: 5,
      output: 25,
      cacheRead: 0.5,
      cacheWrite: 6,
    });
  });

  test('resolveModelFieldDefaults merges declared > catalog > defaults', () => {
    const entry = findCatalogModel(source, {
      providerId: 'anthropic',
      modelId: 'claude-opus-5-5',
      api: 'anthropic-messages',
    });
    expect(
      resolveModelFieldDefaults({ contextWindow: 500_000 }, entry, {
        contextWindow: 128_000,
        maxTokens: 16_384,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        input: ['text'],
      }),
    ).toEqual({
      cost: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6 },
      contextWindow: 500_000,
      maxTokens: 64_000,
      input: ['text', 'image'],
    });
  });
});

describe('cold-slim, stream-retry, and tool-args-repair helpers', () => {
  test('sharedPrefixLength and boundToolResultTextContent', () => {
    expect(sharedPrefixLength(['a', 'b', 'c'], ['a', 'b', 'd'])).toBe(2);
    expect(TOOL_OUTPUT_MAX_BYTES).toBe(32_768);
    expect(boundToolResultTextContent([{ type: 'text', text: 'short' }], 100)).toBeNull();
    const bounded = boundToolResultTextContent(
      [
        { type: 'text', text: 'x'.repeat(500) },
        { type: 'image', data: 'png' },
      ],
      200,
    );
    expect(bounded?.[0]).toMatchObject({ type: 'text' });
    expect(bounded?.[1]).toEqual({ type: 'image', data: 'png' });
  });

  test('retriedAssistantStream retries pre-content errors and converts thrown stream rejections', async () => {
    let attempt = 0;
    const makeStream = () => {
      const items: unknown[] = [];
      let ended = false;
      let wake: (() => void) | null = null;
      const notify = () => {
        const fn = wake;
        wake = null;
        fn?.();
      };
      return {
        push(ev: unknown) {
          items.push(ev);
          const t = (ev as { type?: string } | null)?.type;
          if (t === 'done' || t === 'error') ended = true;
          notify();
        },
        end(msg?: unknown) {
          if (msg !== undefined) items.push({ type: 'error', error: msg });
          ended = true;
          notify();
        },
        async *[Symbol.asyncIterator]() {
          while (items.length > 0 || !ended) {
            if (items.length === 0) {
              await new Promise<void>((resolve) => {
                wake = resolve;
              });
              continue;
            }
            yield items.shift() as { type: string; delta?: string };
          }
        },
      };
    };
    const stream = retriedAssistantStream(
      makeStream,
      { api: 'anthropic-messages', provider: 'anthropic', id: 'm1' },
      () => {
        attempt += 1;
        const events =
          attempt === 1
            ? [{ type: 'error', error: { errorMessage: 'retry me' } }]
            : [{ type: 'text_delta', delta: 'ok' }, { type: 'done' }];
        return {
          push() {},
          end() {},
          async *[Symbol.asyncIterator]() {
            for (const e of events) yield e;
          },
        };
      },
      () => true,
    );
    const seen: unknown[] = [];
    for await (const ev of stream) seen.push(ev);
    expect(attempt).toBe(2);
    expect(seen).toEqual([{ type: 'text_delta', delta: 'ok' }, { type: 'done' }]);
  });

  test('repairToolCallArguments and argumentsErrorText normalize malformed JSON', () => {
    expect(argumentsErrorText('bad\n\nReceived arguments:\n{"a": True,}')).toBe('{"a": True,}');
    expect(argumentsErrorText('no marker')).toBeUndefined();
    expect(repairToolCallArguments("{'a': 'x', 'b': None,}")).toEqual({ a: 'x', b: null });
    expect(
      repairToolCallArguments(
        '{"projectId": "p1", "research": 先读 t3-code 的输入框（1. / 2.）再定方案, "ok": True, "missing": undefined}',
      ),
    ).toEqual({
      projectId: 'p1',
      research: '先读 t3-code 的输入框（1. / 2.）再定方案',
      ok: true,
      missing: null,
    });
    expect(repairToolCallArguments('{"a": "line1\nline2"}')).toEqual({ a: 'line1\nline2' });
    expect(repairToolCallArguments('{')).toEqual({});
    expect(repairToolCallArguments('[1, 2]')).toBeUndefined();
    expect(repairToolCallArguments('"x"')).toBeUndefined();
    expect(repairToolCallArguments('totally not json')).toBeUndefined();
    expect(repairToolCallArguments(`{"a":"${'x'.repeat(256 * 1024)}"}`)).toBeUndefined();
  });
});
