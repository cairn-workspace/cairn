import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildWebhookCurlSnippet,
  buildWebhookUrl,
  isRepoYamlSchedule,
  isWebhookSchedule,
} from '../../apps/nsh/src/lib/automation-runs.ts';

test('isRepoYamlSchedule and isWebhookSchedule classify schedules accurately', () => {
  assert.equal(isRepoYamlSchedule({ kind: 'cron', sourceKind: 'repo_yaml' }), true);
  assert.equal(isRepoYamlSchedule({ kind: 'cron', sourceFile: '.cairn/triggers/ci.yml' }), true);
  assert.equal(isRepoYamlSchedule({ kind: 'cron', sourceKind: 'manual' }), false);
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
