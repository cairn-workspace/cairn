import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { expect, test } from 'vitest';
import {
  CAIRN_ATTR,
  chatAttributes,
  executeToolAttributes,
  GENAI_ATTR,
  GENAI_OPERATION,
  langfuseTraceAttributes,
  observationAttributes,
  otelEnvironment,
  otelErrorMessage,
  stepAttributes,
} from '../src/node/genai-conventions.js';

test('names the operations and the convention keys the issue relies on', () => {
  expect(GENAI_OPERATION).toEqual({
    invokeAgent: 'invoke_agent',
    chat: 'chat',
    executeTool: 'execute_tool',
  });
  expect(GENAI_ATTR.operationName).toBe('gen_ai.operation.name');
  expect(GENAI_ATTR.providerName).toBe('gen_ai.provider.name');
  expect(GENAI_ATTR.requestModel).toBe('gen_ai.request.model');
  expect(GENAI_ATTR.responseFinishReasons).toBe('gen_ai.response.finish_reasons');
  expect(GENAI_ATTR.usageInputTokens).toBe('gen_ai.usage.input_tokens');
  expect(GENAI_ATTR.usageOutputTokens).toBe('gen_ai.usage.output_tokens');
  expect(CAIRN_ATTR.buildId).toBe('cairn.build_id');
  expect(CAIRN_ATTR.baseSha).toBe('cairn.base_sha');
  expect(CAIRN_ATTR.harnessHash).toBe('cairn.harness_hash');
  expect(CAIRN_ATTR.persona).toBe('cairn.persona');
});

test('every key in the maps is namespaced and unique', () => {
  const genai = Object.values(GENAI_ATTR);
  const cairn = Object.values(CAIRN_ATTR);
  expect(genai.every((key) => key.startsWith('gen_ai.'))).toBe(true);
  expect(cairn.every((key) => key.startsWith('cairn.'))).toBe(true);
  expect(new Set([...genai, ...cairn]).size).toBe(genai.length + cairn.length);
});

test('builders emit only keys from the maps and drop absent values', () => {
  const known = new Set<string>([...Object.values(GENAI_ATTR), ...Object.values(CAIRN_ATTR)]);
  const attributes = [
    chatAttributes(
      { model: 'm', finishReason: 'stop', usage: { input: 1 } },
      { provider: 'p', model: 'x' },
    ),
    executeToolAttributes({ name: 't' }),
  ];
  for (const set of attributes) {
    for (const key of Object.keys(set)) expect(known.has(key), key).toBe(true);
    expect(Object.values(set)).not.toContain(undefined);
  }
  expect(attributes[0]?.[GENAI_ATTR.requestModel]).toBe('m');
  expect(attributes[0]?.[GENAI_ATTR.providerName]).toBe('p');
  expect(attributes[0]?.[GENAI_ATTR.responseFinishReasons]).toEqual(['stop']);

  const outputOnly = chatAttributes({ model: 'm', usage: { output: 5 } }, {});
  expect(outputOnly).not.toHaveProperty(GENAI_ATTR.usageInputTokens);
  expect(outputOnly[GENAI_ATTR.usageOutputTokens]).toBe(5);
});

test('chat spans carry cost as Langfuse cost details, and an unpriced turn carries none', () => {
  const priced = chatAttributes({ model: 'gpt-6.1-sol', costUsd: 0.47806 }, {});
  expect(priced['langfuse.observation.cost_details']).toBe('{"total":0.47806}');
  expect(priced).not.toHaveProperty('gen_ai.usage.cost');
  expect(priced).not.toHaveProperty('cairn.cost_usd');
  const unpriced = chatAttributes({ model: 'glm-5.3', usage: { input: 10 }, costUsd: 0 }, {});
  expect(unpriced).not.toHaveProperty('langfuse.observation.cost_details');
  expect(chatAttributes({ model: 'm' }, {})).not.toHaveProperty(
    'langfuse.observation.cost_details',
  );
});

test('trace attributes carry the session on session.id only', () => {
  const attributes = langfuseTraceAttributes({
    name: 'build',
    sessionId: 'todo-1',
    tags: ['cairn'],
    environment: 'dev',
  });
  expect(attributes['session.id']).toBe('todo-1');
  expect(attributes).not.toHaveProperty('langfuse.session.id');
  expect(attributes['langfuse.trace.name']).toBe('build');
  expect(attributes['langfuse.environment']).toBe('dev');
});

test('no other source file spells a gen_ai.* key', () => {
  const src = resolve(import.meta.dirname, '../src');
  const offenders = readdirSync(src, { recursive: true, encoding: 'utf8' })
    .filter((file) => file.endsWith('.ts') && file !== 'genai-conventions.ts')
    .filter((file) => /['"`]gen_ai\./.test(readFileSync(join(src, file), 'utf8')));
  expect(offenders).toEqual([]);
});

test('observationAttributes serializes, redacts credentials, and caps unicode payloads at 32 KiB', () => {
  const input = [{ role: 'user', content: 'hello' }];
  const output = { role: 'assistant', content: [{ type: 'text', text: 'hi' }] };
  expect(observationAttributes({ input, output })).toEqual({
    'langfuse.observation.input': JSON.stringify(input),
    'langfuse.observation.output': JSON.stringify(output),
  });
  expect(observationAttributes({})).toEqual({});

  const secret = `sk-${'a'.repeat(30)}`;
  const redacted = JSON.stringify(
    observationAttributes({
      input: [{ role: 'user', content: `use ${secret}`, token: 'private-value' }],
      output: { role: 'assistant', content: { authorization: 'private-value' } },
    }),
  );
  expect(redacted).not.toContain(secret);
  expect(redacted).not.toContain('private-value');
  expect(redacted).toContain('[REDACTED]');

  const largeInput = Array.from({ length: 40 }, (_, index) => ({
    role: 'user',
    content: `${index} ${'😀'.repeat(10_000)}`,
  }));
  const attrs = observationAttributes({ input: largeInput, output: '\u0000'.repeat(100_000) });
  for (const value of Object.values(attrs)) {
    expect(typeof value).toBe('string');
    expect(Buffer.byteLength(String(value))).toBeLessThanOrEqual(32_768);
    expect(() => JSON.parse(String(value))).not.toThrow();
  }
  const messages = JSON.parse(String(attrs['langfuse.observation.input']));
  expect(messages).toHaveLength(16);
  expect(messages.at(-1).role).toBe('user');
  expect(messages.at(-1).content.startsWith('39 ')).toBe(true);
  expect(messages.at(-1).content).toContain('[truncated]');

  const exactLimit = 'a'.repeat(32_768);
  expect(observationAttributes({ output: exactLimit })['langfuse.observation.output']).toBe(
    exactLimit,
  );
});

test('otelEnvironment validates pattern and rejects langfuse-prefixed values', () => {
  expect(otelEnvironment({})).toBeNull();
  expect(otelEnvironment({ CAIRN_OTEL_ENVIRONMENT: '  Prod_1  ' })).toBe('prod_1');
  expect(otelEnvironment({ CAIRN_OTEL_ENVIRONMENT: 'invalid!' })).toBeNull();
  expect(otelEnvironment({ CAIRN_OTEL_ENVIRONMENT: 'langfuse-prod' })).toBeNull();
});

test('stepAttributes includes route metadata only when route is defined', () => {
  const withoutRoute = stepAttributes({ stepId: 's1', kind: 'code', checkpointCommit: null });
  expect(withoutRoute).not.toHaveProperty(CAIRN_ATTR.routeRejected);

  const nullRoute = stepAttributes({
    stepId: 's2',
    kind: 'code',
    checkpointCommit: null,
    route: null,
  });
  expect(nullRoute).not.toHaveProperty(CAIRN_ATTR.routeRejected);

  const withRoute = stepAttributes({
    stepId: 's3',
    kind: 'code',
    checkpointCommit: 'abc',
    route: {
      harness: 'pi',
      provider: 'openai',
      modelId: 'gpt-5',
      difficulty: 'medium',
      reason: 'default',
      rejected: [{ model: 'other' }],
    },
  });
  expect(withRoute[CAIRN_ATTR.routeRejected]).toBe('[{"model":"other"}]');
});

test.each([
  'sk-short',
  'sk-ant-api03-secret',
  'oat01-secret',
  'ghp_secret',
  'gho_secret',
  'github_pat_secret',
  'Bearer abc.def+/=',
  'bearer secret',
  'token=secret',
  'key="secret value"',
  'TOKEN=secret',
  'key=secret',
])('otelErrorMessage redacts credential %s', (credential) => {
  expect(otelErrorMessage(`before ${credential} after`)).toBe('before <redacted> after');
});

test('otelErrorMessage redacts encrypted secrets, IPv4 URLs, and normalizes/caps at 500 chars', () => {
  expect(
    otelErrorMessage(
      `v1:${'a'.repeat(44)} at https://192.0.2.1:8080/x http://user:pass@198.51.100.2/path`,
    ),
  ).toBe('<redacted> at https://<ip>:8080/x http://user:pass@<ip>/path');
  expect(otelErrorMessage('version 1.2.3.4 at https://example.com')).toBe(
    'version 1.2.3.4 at https://example.com',
  );
  expect(otelErrorMessage('request (https://192.0.2.1), "http://198.51.100.2"')).toBe(
    'request (https://<ip>), "http://<ip>"',
  );
  expect(otelErrorMessage('  first\r\n second\tthird  ')).toBe('first second third');
  expect(otelErrorMessage(`${'x'.repeat(490)} token=${'s'.repeat(600)}`)).toBe(
    `${'x'.repeat(490)} <redacted`.slice(0, 500),
  );
  expect(otelErrorMessage('x'.repeat(600))).toHaveLength(500);
});

test.each([null, undefined, '', ' \n '])(
  'otelErrorMessage omits absent or blank reasons',
  (reason) => {
    expect(otelErrorMessage(reason)).toBeUndefined();
  },
);
