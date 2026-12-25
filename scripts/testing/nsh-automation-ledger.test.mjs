import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildWebhookCurlSnippet,
  buildWebhookUrl,
  formatTriggerSyncSummary,
  isRepoYamlSchedule,
  isWebhookSchedule,
  normalizeActivityItems,
} from '../../apps/nsh/src/lib/automation-ledger.ts';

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

test('normalizeActivityItems merges runs and deliveries newest-first with normalized tone and retryScheduleId', () => {
  const items = normalizeActivityItems({
    runs: [
      {
        id: 'run-1',
        scheduleId: 'sched-1',
        triggerKind: 'webhook',
        status: 'failed',
        error: 'timeout after 30s',
        createdAt: 2000,
      },
      {
        id: 'run-2',
        scheduleId: 'sched-2',
        triggerKind: 'cron',
        status: 'succeeded',
        createdAt: 1000,
      },
    ],
    deliveries: [
      {
        id: 'del-1',
        source: 'github',
        eventType: 'pull_request.opened',
        status: 'rejected',
        scheduleId: 'sched-1',
        error: 'invalid signature',
        payloadSummary: '{"pr":42}',
        createdAt: 3000,
      },
    ],
  });

  assert.deepEqual(
    items.map((i) => [i.id, i.tone, i.retryScheduleId]),
    [
      ['del-1', 'error', 'sched-1'],
      ['run-1', 'error', 'sched-1'],
      ['run-2', 'ok', 'sched-2'],
    ],
  );
  assert.equal(items[0].error, 'invalid signature');
  assert.equal(items[0].payloadSummary, '{"pr":42}');
});

test('formatTriggerSyncSummary extracts numeric counts and error count', () => {
  assert.deepEqual(
    formatTriggerSyncSummary({
      projectId: 'p1',
      synced: 3,
      created: 1,
      updated: 2,
      disabled: 0,
      errors: [{ file: 'bad.yml', message: 'invalid cron' }],
    }),
    { synced: 3, created: 1, updated: 2, disabled: 0, errorCount: 1 },
  );
});
