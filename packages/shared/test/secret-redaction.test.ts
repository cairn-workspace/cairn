import { afterEach, expect, test } from 'vitest';
import {
  clearRegisteredSecretsForTest,
  redactPostContent,
  redactPostText,
  redactSecrets,
  redactText,
  registerSecretValue,
  registerSecretValues,
  replaceSecretValueGroup,
} from '../src/index.js';

afterEach(() => {
  clearRegisteredSecretsForTest();
});

test('redacts credentials in nested values and keys without changing the source', () => {
  const token = `ghp_${'A'.repeat(36)}`;
  const nested = { [token]: `Bearer ${token}` };
  const source = { nested: [nested], normal: 12, nullable: null };
  expect(redactSecrets(source)).toEqual({
    value: { nested: [{ '[REDACTED]': '[REDACTED]' }], normal: 12, nullable: null },
    count: 2,
  });
  expect(Object.keys(nested)).toEqual([token]);
});

test.each([
  `sk-${'a'.repeat(32)}`,
  `github_pat_${'a'.repeat(40)}`,
  `v1:${'a'.repeat(40)}`,
  `ya29.${'a'.repeat(48)}`,
  `1//0g${'a'.repeat(48)}`,
  'Bearer abc.def-ghi_123',
])('recognizes credential family %s', (token) => {
  expect(redactSecrets(`before ${token} after`)).toEqual({
    value: 'before [REDACTED] after',
    count: 1,
  });
});

test('preserves ordinary text and has no regex state between calls', () => {
  expect(redactSecrets('sk- task ghp_ issue v1:release')).toEqual({
    value: 'sk- task ghp_ issue v1:release',
    count: 0,
  });
  const token = `ghp_${'A'.repeat(36)}`;
  expect(redactSecrets(token)).toEqual(redactSecrets(token));
});

test.each([
  'task-hover-redesign-preview.html',
  '![task-hover-redesign-preview.html](attachment:team-1/file-1.html)',
  'disk-usage-summary-report.html',
  'mask-overlay-v2-preview.png',
  'ask-user-question-card-preview.html',
  'flask-api-redesign-demo.html',
  'task-d0dlyKoEIjYi0AHUH5n12.html',
  'disk-d0dlyKoEIjYi0AHUH5n12.log',
])('preserves kebab-case filename containing sk-: %s', (text) => {
  expect(redactSecrets(text)).toEqual({
    value: text,
    count: 0,
  });
});

test.each([`sk-proj-${'a'.repeat(32)}`, `sk-ant-api03-${'A'.repeat(32)}`])(
  'still redacts real hyphenated sk- secret %s',
  (secret) => {
    expect(redactSecrets(`key=${secret}`)).toEqual({
      value: 'key=[REDACTED]',
      count: 1,
    });
  },
);

test.each([
  [`chief-${'x'.repeat(18)}-sk-${'A'.repeat(21)}`, `chief-${'x'.repeat(18)}-[REDACTED]`],
  [`chief-${'x'.repeat(18)}_SK-${'A'.repeat(21)}`, `chief-${'x'.repeat(18)}_[REDACTED]`],
  [`chief-sk-${'A'.repeat(18)}-${'B'.repeat(21)}`, 'chief-[REDACTED]'],
])('redacts forged chief-shaped credentials even in sourceBuildId: %s', (forged, redacted) => {
  expect(forged).toMatch(/^chief-[A-Za-z0-9][A-Za-z0-9_-]{20}-[A-Za-z0-9][A-Za-z0-9_-]{20}$/);
  expect(redactSecrets({ sourceBuildId: forged, nested: [{ [forged]: forged }] })).toEqual({
    value: { sourceBuildId: redacted, nested: [{ [redacted]: redacted }] },
    count: 3,
  });
});

test('rejects redacted key collisions instead of losing data', () => {
  expect(() =>
    redactSecrets({ [`ghp_${'a'.repeat(36)}`]: 1, [`ghp_${'b'.repeat(36)}`]: 2 }),
  ).toThrow();
});

const A = 'A'.repeat(44);
const ghp = (fill: string) => `ghp_${fill.repeat(36)}`;
const pat = (fill: string) => `github_pat_${fill.repeat(40)}`;
const sk = (fill: string) => `sk-${fill.repeat(32)}`;
const envelope = (fill: string) => `v1:${fill.repeat(44)}`;

test.each([
  [
    'Bearer then Bearer',
    'Authorization: Bearer first-secretBearer second-secret',
    'Authorization: ',
  ],
  ['Bearer then v1 envelope', `x Bearer tokv1:${A}`, 'x '],
  ['Bearer then ghp_', `Bearer abc${ghp('C')}`, ''],
  ['Bearer then github_pat_', `Bearer abc${pat('C')}`, ''],
  ['Bearer then sk-', `Bearer abc${sk('C')}`, ''],
  ['envelope then envelope', `${envelope('A')}${envelope('B')}`, ''],
  ['envelope then Bearer', `${envelope('A')}Bearer tail-secret`, ''],
  ['ghp_ then ghp_', `${ghp('A')}${ghp('B')}`, ''],
  ['ghp_ then github_pat_', `${ghp('A')}${pat('B')}`, ''],
  ['github_pat_ then sk-', `${pat('A')}${sk('B')}`, ''],
  ['sk- then sk-', `${sk('A')}${sk('B')}`, ''],
  ['sk- then envelope', `${sk('A')}${envelope('B')}`, ''],
  ['sk- then Bearer', `${sk('A')}Bearer tail-secret`, ''],
])('leaves no secret material when %s are glued', (_name, text, residue) => {
  const { value, count } = redactSecrets(text);
  expect(count).toBeGreaterThan(0);
  expect((value as string).replaceAll('[REDACTED]', '')).toBe(residue);
});

test('a Bearer token that is itself a known credential stays one match', () => {
  expect(redactSecrets(`Bearer ${ghp('A')}`)).toEqual({ value: '[REDACTED]', count: 1 });
  expect(redactSecrets(`Bearer ${sk('A')}`)).toEqual({ value: '[REDACTED]', count: 1 });
});

test.each([
  ['ghp_', `ghp_${'A'.repeat(10)}ghp_${'B'.repeat(22)}`],
  ['sk-', `sk-${'A'.repeat(10)}sk-${'B'.repeat(22)}`],
  ['github_pat_', `github_pat_${'A'.repeat(10)}ghp_${'B'.repeat(22)}`],
])(
  'a %s credential with an embedded prefix before its minimum length is fully redacted',
  (_name, text) => {
    expect(redactSecrets(text)).toEqual({ value: '[REDACTED]', count: 1 });
  },
);

test.each([
  ['ghp_', 'ghp_'],
  ['sk-', 'sk-'],
  ['Bearer', 'Bearer '],
  ['v1:', 'v1:'],
  ['ya29.', 'ya29.'],
  ['1//', '1//'],
])('repeated %s prefixes redact in linear time', (_name, unit) => {
  const text = unit.repeat(16384);
  const started = performance.now();
  redactSecrets(text);
  expect(performance.now() - started).toBeLessThan(500);
});

test('redacts login URLs, authorization headers and explicit access tokens', () => {
  const token = 'synthetic-access-token-for-logs';
  const source = {
    url: `http://localhost/app#token=${token}`,
    stream: `/stream?token=${token}`,
    headers: { Authorization: 'Basic dXNlcjpwYXNz', authorization: 'custom credential' },
    error: `access denied for ${token}`,
  };
  const text = JSON.stringify(redactSecrets(source, [token]).value);
  expect(text.includes(token)).toBe(false);
  expect(text.includes('#token=')).toBe(false);
  expect(text.includes('dXNlcjpwYXNz')).toBe(false);
  expect(text.includes('custom credential')).toBe(false);
});

test('preserves query separators when redacting token parameters', () => {
  expect(redactSecrets('/stream?token=synthetic&other=1').value).toBe('/stream?[REDACTED]&other=1');
});

test('authorization redaction preserves incomplete Bearer prefixes and surrounding text', () => {
  expect(redactSecrets('Authorization: Bearer ').value).toBe('Authorization: Bearer ');
  expect(redactSecrets('Authorization: Basic dXNlcjpwYXNz after').value).toBe(
    'Authorization: [REDACTED] after',
  );
});

test('preserves ordinary Basic prose outside an authorization header', () => {
  expect(redactSecrets('Basic functionality and basic examples').value).toBe(
    'Basic functionality and basic examples',
  );
});

test('centralized registry masks registered secrets and OAuth codes as whole tokens without corrupting words, emails, or domains', () => {
  const secret = 'acme-team-secret';
  const oauthCode = 'oauth_code_9x7k2m4p';
  registerSecretValue(secret);
  registerSecretValues([oauthCode]);

  const input = [
    `token=${secret}`,
    `callback?code=${oauthCode}&state=xyz`,
    `word=my_${secret}_suffix`,
    `email=alice@${secret}.example.com`,
    `domain=https://${secret}.example.com/v1`,
    `plain=Basic functionality and password prompt text`,
    `sentence=${secret}.`,
  ].join(' | ');

  const redacted = redactText(input);
  expect(redacted).toContain('token=[REDACTED]');
  expect(redacted).toContain('callback?code=[REDACTED]&state=xyz');
  expect(redacted).toContain(`word=my_${secret}_suffix`);
  expect(redacted).toContain(`email=alice@${secret}.example.com`);
  expect(redacted).toContain(`domain=https://${secret}.example.com/v1`);
  expect(redacted).toContain('plain=Basic functionality and password prompt text');
  expect(redacted).toContain('sentence=[REDACTED].');
});

test('replaceSecretValueGroup updates active group secrets and drops removed ones', () => {
  replaceSecretValueGroup('team-secrets', [{ values: ['first-team-secret'] }]);
  expect(redactText('use first-team-secret now')).toBe('use [REDACTED] now');

  replaceSecretValueGroup('team-secrets', [{ values: ['second-team-secret'] }]);
  expect(redactText('use first-team-secret now')).toBe('use first-team-secret now');
  expect(redactText('use second-team-secret now')).toBe('use [REDACTED] now');
});

test('redactPostText and redactPostContent mask known key prefixes and registered secrets while keeping emails and domains intact', () => {
  registerSecretValue('team-vault-token-77');
  const jwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiIxMjM0NTY3ODkwIn0', 'signaturepart12345'].join(
    '.',
  );
  const slackBot = ['xoxb', '123456789012', '123456789012', 'abcdefghijklmnopqrstuvwx'].join('-');
  const input = `Reply to dev@team-vault-token-77.example.com about https://team-vault-token-77.example.com using team-vault-token-77, ${slackBot}, and ${jwt}.`;
  const post = redactPostText(input);
  expect(post).toContain('dev@team-vault-token-77.example.com');
  expect(post).toContain('https://team-vault-token-77.example.com');
  expect(post).toContain('using [REDACTED], [REDACTED], and [REDACTED].');

  const blocks = redactPostContent([
    { type: 'thinking', thinking: `Thinking with team-vault-token-77 and ${slackBot}` },
    { type: 'text', text: 'Send email to ops@example.com' },
  ]);
  expect(blocks).toEqual([
    { type: 'thinking', thinking: 'Thinking with [REDACTED] and [REDACTED]' },
    { type: 'text', text: 'Send email to ops@example.com' },
  ]);
});

test('task branch names cairn/task-<id> pass through unchanged', () => {
  const id = '8sQmfu2OHk7duEx3FgMIG';
  const words = [`branch cairn/task-${id} pushed`, `cairn/task-${id}`, `cairn/task-${id}.`];
  for (const text of words) {
    expect(redactText(text)).toBe(text);
    expect(redactPostText(text)).toBe(text);
  }
});

test('keys stay redacted after separators, quotes, line starts, Bearer, JSON and env lines', () => {
  const key = `sk-${'a1B2c3D4e5'.repeat(3)}`;
  const gh = `ghp_${'A'.repeat(36)}`;
  const cases: Array<[string, string]> = [
    [`token ${key} end`, 'token [REDACTED] end'],
    [`"${key}"`, '"[REDACTED]"'],
    [`'${key}'`, "'[REDACTED]'"],
    [`key=${key}`, 'key=[REDACTED]'],
    [`key:${key}`, 'key:[REDACTED]'],
    [`call(${key})`, 'call([REDACTED])'],
    [`${key}`, '[REDACTED]'],
    [`first\n${key}\nlast`, 'first\n[REDACTED]\nlast'],
    [`Authorization: Bearer ${key}`, 'Authorization: [REDACTED]'],
    [`OPENAI_API_KEY=${key}`, 'OPENAI_API_KEY=[REDACTED]'],
    [`{"apiKey":"sk-ant-${'x9Y8z7W6v5'.repeat(3)}"}`, '{"apiKey":"[REDACTED]"}'],
    [`中文密钥${key}`, '中文密钥[REDACTED]'],
    [`export GH=${gh}`, 'export GH=[REDACTED]'],
    [`Bearer abc-${key}`, '[REDACTED][REDACTED]'],
  ];
  for (const [input, expected] of cases) {
    expect(redactText(input)).toBe(expected);
  }
});

test('composes OAR REDACTION_RULES and redactRecord for Grok MCP and CodeBuddy auth frames', () => {
  const grokFrame = {
    sessionId: 's-1',
    agentPath: [],
    seq: 1,
    receivedAt: 1000,
    kind: 'frame',
    body: {
      type: '_x.ai/mcp/servers_updated',
      native: {
        servers: [
          {
            name: 'local-mcp',
            env: { CUSTOM_PLAIN_CRED: 'plain-unprefixed-value' },
            bearer_token: 'opaque-bearer',
          },
        ],
      },
      events: [],
    },
  };
  const { value, count } = redactSecrets(grokFrame);
  expect(count).toBeGreaterThan(0);
  const native = (
    value as {
      body: { native: { servers: Array<{ env: Record<string, string>; bearer_token: string }> } };
    }
  ).body.native;
  expect(native.servers[0]?.env.CUSTOM_PLAIN_CRED).toBe('[redacted]');
  expect(native.servers[0]?.bearer_token).toBe('[redacted]');

  const codebuddyFrame = {
    sessionId: 's-1',
    agentPath: [],
    seq: 2,
    receivedAt: 1001,
    kind: 'frame',
    body: {
      type: '_codebuddy.ai/authUrl',
      native: { authUrl: 'https://login.example.test/oauth?code=secret-code' },
      events: [],
    },
  };
  const postRedacted = redactPostContent(codebuddyFrame) as {
    body: { native: { authUrl: string } };
  };
  expect(postRedacted.body.native.authUrl).toBe('[redacted]');
});

test('redacts tok_live_ and tok_test_ secrets while leaving ordinary tok_info_ text untouched', () => {
  expect(redactSecrets('token=tok_live_example_998877')).toEqual({
    value: 'token=[REDACTED]',
    count: 1,
  });
  expect(redactSecrets('key tok_test_abcd1234 ok')).toEqual({
    value: 'key [REDACTED] ok',
    count: 1,
  });
  expect(redactSecrets('label tok_info_12345678')).toEqual({
    value: 'label tok_info_12345678',
    count: 0,
  });
});

test('redacts registered token in URL userinfo while skipping tokens with non-sentence trailing suffixes', () => {
  const token = 'cairnRegisteredBoundary99';
  replaceSecretValueGroup('test-s175-boundary', [{ values: [token] }]);
  try {
    expect(redactText(`https://${token}@example.com/repo`)).toBe(
      'https://[REDACTED]@example.com/repo',
    );
    expect(redactText(`${token}.example`)).toBe(`${token}.example`);
  } finally {
    replaceSecretValueGroup('test-s175-boundary', []);
  }
});

test('preserves object and array referential identity in redactPostContent and skips non-frame OAR records', () => {
  const unchangedArray = ['hello', 'world'];
  expect(redactPostContent(unchangedArray)).toBe(unchangedArray);

  const unchangedObject = { kind: 'text', text: 'hello world' };
  expect(redactPostContent(unchangedObject)).toBe(unchangedObject);

  const nullBodyFrame = { kind: 'frame', body: null };
  expect(redactPostContent(nullBodyFrame)).toBe(nullBodyFrame);

  const nonFrameOarLike = {
    sessionId: 's-1',
    agentPath: [],
    seq: 2,
    receivedAt: 1001,
    kind: 'note',
    body: {
      type: '_codebuddy.ai/authUrl',
      native: { authUrl: 'https://login.example.test/oauth?code=secret-code' },
      events: [],
    },
  };
  expect(redactPostContent(nonFrameOarLike)).toBe(nonFrameOarLike);

  const redactedThinking = {
    type: 'redacted_thinking',
    data: 'tok_live_example_998877',
    extra: 'tok_live_example_998877',
  };
  expect(redactPostContent(redactedThinking)).toEqual({
    type: 'redacted_thinking',
    data: 'tok_live_example_998877',
    extra: '[REDACTED]',
  });

  expect(redactSecrets({ authorization: null })).toEqual({
    value: { authorization: null },
    count: 0,
  });
  expect(() =>
    redactSecrets({ tok_live_example_111111: 'a', tok_live_example_222222: 'b' }),
  ).toThrow('Redacted object keys collide');
});
