import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AUTO_FAILURE_LABEL,
  computeFingerprint,
  extractFailureCauses,
  formatFailureIntakeLines,
  MS_PER_DAY,
  normalizeFailureText,
  parseAutoFailureMarker,
  parsePreviousCount,
  syncFailureIssues,
} from './self-use-failure-intake.mjs';

function createFakeClient(initialOpenIssues = []) {
  const issues = initialOpenIssues.map((issue) => ({ ...issue }));
  let nextNumber = issues.reduce((max, item) => Math.max(max, item.number ?? 0), 0) + 1;
  const calls = {
    ensureLabel: [],
    listOpenIssues: [],
    createIssue: [],
    updateIssue: [],
    closeIssue: [],
  };
  return {
    calls,
    issues,
    ensureLabel(name, color, description) {
      calls.ensureLabel.push({ name, color, description });
    },
    listOpenIssues(label) {
      calls.listOpenIssues.push({ label });
      return issues.filter((i) => i.state !== 'closed').map((i) => ({ ...i }));
    },
    createIssue({ title, body, labels }) {
      const number = nextNumber++;
      const url = `https://github.com/xiechimon/cairn/issues/${number}`;
      issues.push({
        number,
        title,
        body,
        labels,
        url,
        state: 'open',
        updatedAt: new Date().toISOString(),
      });
      calls.createIssue.push({ number, title, body, labels });
      return { number, url };
    },
    updateIssue(number, patch) {
      calls.updateIssue.push({ number, ...patch });
      const t = issues.find((i) => i.number === number);
      if (t) {
        if (patch.body !== undefined) t.body = patch.body;
        if (patch.title !== undefined) t.title = patch.title;
      }
    },
    closeIssue(number, comment) {
      calls.closeIssue.push({ number, comment });
      const t = issues.find((i) => i.number === number);
      if (t) t.state = 'closed';
    },
  };
}

const NOW = Date.parse('2026-12-13T12:00:00.000Z');
const BASE_SUMMARY = {
  window: { since: '2026-12-10T12:00:00.000Z', until: '2026-12-13T12:00:00.000Z' },
  target: 'prod',
  topFailures: [],
  acceptanceEvals: { runsRecorded: 0, scenarios: [], canaryOnly: [] },
  productionSlos: { ok: true, breaches: [] },
};

describe('s174 failure intake normalization & extraction', () => {
  it('normalizes volatile tokens to one deterministic fingerprint', () => {
    const a = normalizeFailureText(
      '2026-12-13T10:15:22.123Z req 550e8400-e29b-41d4-a716-446655440000 at http://127.0.0.1:8787 /tmp/cairn-abc123/run.log sha 74c82f2f9157d4e008e682cc7144ac161cef6cdb exit 128',
    );
    const b = normalizeFailureText(
      '2026-12-14T11:22:33Z req 11111111-2222-3333-4444-555555555555 at http://127.0.0.1:9999 /tmp/cairn-xyz999/other.log sha deadbeef1234567890abcdef1234567890abcdef exit 1',
    );
    assert.equal(a, b);
    assert.equal(computeFingerprint('task_failure', a), computeFingerprint('task_failure', b));
    assert.notEqual(
      computeFingerprint('task_failure', a),
      computeFingerprint('coordinator_failure', a),
    );
  });

  it('extracts prod failures, eval failures (excluding infra), and SLO breaches sorted by impact', () => {
    const summary = {
      ...BASE_SUMMARY,
      acceptanceEvals: {
        runsRecorded: 3,
        scenarios: [
          {
            scenario: 'code-task',
            last: [{ at: '2026-12-13T09:00:00Z', mode: 'weekly', verdict: 'fail' }],
          },
          {
            scenario: 'computer',
            last: [{ at: '2026-12-13T09:00:00Z', mode: 'weekly', verdict: 'no-verdict' }],
          },
          {
            scenario: 'mail',
            last: [{ at: '2026-12-13T09:00:00Z', mode: 'weekly', verdict: 'infra:credentials' }],
          },
          {
            scenario: 'digest',
            last: [{ at: '2026-12-13T09:00:00Z', mode: 'weekly', verdict: 'pass' }],
          },
        ],
        canaryOnly: [],
      },
      productionSlos: {
        ok: false,
        breaches: [{ slo: 'task_success_rate', actual: '66.7%', threshold: '>= 90.0%' }],
      },
    };
    const rawData = {
      taskRuns: [
        {
          id: 'r1',
          at: NOW - 3600_000,
          status: 'failed',
          title: '#10 Fix',
          failureText: 'git clone failed (exit 128)',
          models: ['sonnet'],
        },
      ],
      coordRuns: [],
    };
    const causes = extractFailureCauses({ summary, rawData, nowMs: NOW });
    assert.deepEqual(
      causes.map((c) => c.kind),
      ['slo_breach', 'eval_failure', 'task_failure'],
    );
  });
});

describe('s174 failure intake upsert, auto-close, cap, and dry-run', () => {
  it('opens one issue on first failure and only bumps count on second identical failure', () => {
    const client = createFakeClient();
    const first = syncFailureIssues({
      summary: BASE_SUMMARY,
      rawData: {
        taskRuns: [
          {
            id: 'r1',
            at: NOW - 60_000,
            status: 'failed',
            title: '#1 Seed',
            failureText: 'runner crashed pid 101',
            models: ['flash'],
          },
        ],
        coordRuns: [],
      },
      nowMs: NOW,
      client,
    });
    assert.equal(first.created.length, 1);
    assert.equal(client.calls.ensureLabel[0].name, AUTO_FAILURE_LABEL);
    assert.ok(parseAutoFailureMarker(client.issues[0].body)?.fingerprint);
    assert.equal(parsePreviousCount(client.issues[0].body), 1);

    const second = syncFailureIssues({
      summary: BASE_SUMMARY,
      rawData: {
        taskRuns: [
          {
            id: 'r2',
            at: NOW + 60_000,
            status: 'failed',
            title: '#2 Seed',
            failureText: 'runner crashed pid 202',
            models: ['flash'],
          },
        ],
        coordRuns: [],
      },
      nowMs: NOW + 120_000,
      client,
    });
    assert.equal(second.created.length, 0);
    assert.equal(second.updated.length, 1);
    assert.equal(second.updated[0].count, 2);
    assert.equal(client.issues.length, 1);
    assert.equal(parsePreviousCount(client.issues[0].body), 2);
  });

  it('closes issues under threshold for 7 days and keeps 6-day issues open', () => {
    const oldTs = new Date(NOW - 7 * MS_PER_DAY - 1000).toISOString();
    const recentTs = new Date(NOW - 6 * MS_PER_DAY).toISOString();
    const client = createFakeClient([
      {
        number: 10,
        state: 'open',
        body: `<!-- cairn-auto-failure:v1 fingerprint=aaaaaaaaaaaa last_seen=${oldTs} -->\n- **Count:** 3`,
      },
      {
        number: 11,
        state: 'open',
        body: `<!-- cairn-auto-failure:v1 fingerprint=bbbbbbbbbbbb last_seen=${recentTs} -->\n- **Count:** 2`,
      },
    ]);
    const res = syncFailureIssues({
      summary: BASE_SUMMARY,
      rawData: { taskRuns: [], coordRuns: [] },
      nowMs: NOW,
      client,
    });
    assert.equal(res.closed.length, 1);
    assert.equal(res.closed[0].number, 10);
    assert.equal(res.keptOpen.length, 1);
    assert.equal(res.keptOpen[0].number, 11);
  });

  it('caps open auto:failure issues at 10 highest-impact first and reports cappedCount', () => {
    const client = createFakeClient();
    const taskRuns = Array.from({ length: 12 }, (_, idx) => ({
      id: `r-${idx}`,
      at: NOW - 1000 * idx,
      status: 'failed',
      title: `#${idx}`,
      failureText: `distinct error alpha-${String.fromCharCode(97 + idx)}`,
      models: ['flash'],
    }));
    const summary = {
      ...BASE_SUMMARY,
      productionSlos: {
        ok: false,
        breaches: [{ slo: 'task_success_rate', actual: '50%', threshold: '>= 90%' }],
      },
    };
    const res = syncFailureIssues({
      summary,
      rawData: { taskRuns, coordRuns: [] },
      nowMs: NOW,
      client,
    });
    assert.equal(res.created.length, 10);
    assert.equal(res.created[0].kind, 'slo_breach');
    assert.equal(res.cappedCount, 3);
    assert.ok(formatFailureIntakeLines(res).some((l) => l.includes('capped=3')));
  });

  it('dryRun performs zero mutating client calls', () => {
    const client = createFakeClient();
    const res = syncFailureIssues({
      summary: BASE_SUMMARY,
      rawData: {
        taskRuns: [
          {
            id: 'r1',
            at: NOW,
            status: 'failed',
            title: '#1',
            failureText: 'boom',
            models: ['flash'],
          },
        ],
        coordRuns: [],
      },
      nowMs: NOW,
      dryRun: true,
      client,
    });
    assert.equal(res.created.length, 1);
    assert.equal(client.calls.createIssue.length, 0);
    assert.equal(client.calls.ensureLabel.length, 0);
  });
});
