import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildWebhookCurlSnippet,
  buildWebhookUrl,
  isWebhookSchedule,
} from '../../apps/nsh/src/lib/automation-runs.ts';

test('isWebhookSchedule tells a webhook from a cron', () => {
  assert.equal(isWebhookSchedule({ kind: 'webhook' }), true);
  assert.equal(isWebhookSchedule({ kind: 'cron' }), false);
});

test('buildWebhookUrl and buildWebhookCurlSnippet strip trailing slashes and scope to /api/webhook/schedule', () => {
  const url = buildWebhookUrl('https://cairn.example.com///', 'tok_abc123');
  assert.equal(url, 'https://cairn.example.com/api/webhook/schedule/tok_abc123');
  const curl = buildWebhookCurlSnippet(url);
  assert.ok(curl.includes('POST'));
  assert.ok(curl.includes(url));
  assert.ok(curl.includes('X-Cairn-Signature-256'));
});
