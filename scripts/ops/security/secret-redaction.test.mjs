import assert from 'node:assert/strict';
import test from 'node:test';
import { redactError, redactReport, redactSecrets, redactValue } from './secret-redaction.mjs';

const OWNER_TOKEN = 'test-owner-token-value-not-a-real-secret';

test('redacts bearer, authorization, cookie and token assignments', () => {
  const lines = [
    `Authorization: Bearer ${OWNER_TOKEN}`,
    `authorization: "Bearer ${OWNER_TOKEN}"`,
    'Cookie: cairn_auth=7d1f0b2c9e; cairn_browser=mark123',
    'Set-Cookie: cairn_auth=7d1f0b2c9e; Path=/; HttpOnly',
    `CAIRN_TOKEN=${OWNER_TOKEN}`,
    '{"token":"plain-token-value","apiKey":"plain-api-key-value"}',
  ].join('\n');
  const out = redactSecrets(lines);
  assert.equal(out.includes(OWNER_TOKEN), false);
  assert.equal(out.includes('7d1f0b2c9e'), false);
  assert.equal(out.includes('plain-token-value'), false);
  assert.equal(out.includes('plain-api-key-value'), false);
  assert.match(out, /Authorization: \[REDACTED\]/i);
  assert.match(out, /Cookie: \[REDACTED\]/i);
  assert.match(out, /CAIRN_TOKEN=\[REDACTED\]/);
});

test('redacts token query parameters and known credential shapes', () => {
  const out = redactSecrets(
    'GET /api/teams?token=abc123def456&x=1 cairn_secretkeyvalue1234 ghp_1234567890abcdef',
  );
  assert.equal(out.includes('abc123def456'), false);
  assert.equal(out.includes('cairn_secretkeyvalue1234'), false);
  assert.equal(out.includes('ghp_1234567890abcdef'), false);
  assert.match(out, /token=\[REDACTED\]&x=1/);
});

test('redactValue removes the exact secret even when no pattern matches it', () => {
  const secret = 'plainvalue-without-shape';
  const out = redactValue(`remote said ${secret} twice: ${secret}`, secret);
  assert.equal(out.includes(secret), false);
  assert.match(out, /remote said \[REDACTED\] twice: \[REDACTED\]/);
});

test('redactError keeps the message and stack but drops credentials', () => {
  const err = new Error(`fetch failed with Authorization: Bearer ${OWNER_TOKEN}`);
  err.cause = new Error(`cookie cairn_auth=7d1f0b2c9e was rejected`);
  const out = redactError(err);
  assert.equal(out instanceof Error, true);
  assert.equal(out.message.includes(OWNER_TOKEN), false);
  assert.equal(out.stack.includes(OWNER_TOKEN), false);
  assert.equal(String(out.cause).includes('7d1f0b2c9e'), false);
});

test('redactReport masks secret-named keys and secret-shaped values in nested data', () => {
  const out = redactReport({
    cookie: 'cairn_auth=7d1f0b2c9e',
    headers: { authorization: `Bearer ${OWNER_TOKEN}` },
    log: `request used Bearer ${OWNER_TOKEN}`,
    url: '/app',
  });
  assert.equal(out.cookie, '[REDACTED]');
  assert.equal(out.headers.authorization, '[REDACTED]');
  assert.equal(out.log.includes(OWNER_TOKEN), false);
  assert.equal(out.url, '/app');
});
