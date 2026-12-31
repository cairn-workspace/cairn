import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  AUTO_FAILURE_LABEL,
  computeFingerprint,
  createGhIssueClient,
  DEFAULT_AUTO_FAILURE_ISSUE_TYPE,
  DEFAULT_REPO,
  extractFailureCauses,
  formatFailureIntakeLines,
  isExternalBillingFailure,
  MS_PER_DAY,
  normalizeFailureText,
  parseAutoFailureMarker,
  parsePreviousCount,
  syncFailureIssues,
  syncSoakFailureIssues,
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
    listClosedIssues() {
      return issues.filter((i) => i.state === 'closed').map((i) => ({ ...i }));
    },
    createIssue({ title, body, labels, type, priority }) {
      const number = nextNumber++;
      const url = `https://github.com/cairn-workspace/cairn/issues/${number}`;
      issues.push({
        number,
        title,
        body,
        labels,
        type,
        priority,
        url,
        state: 'open',
        updatedAt: new Date().toISOString(),
      });
      calls.createIssue.push({ number, title, body, labels, type, priority });
      return { number, url, type, priority };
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
      if (t) {
        t.state = 'closed';
        t.closedAt = t.closedAt ?? new Date(NOW).toISOString();
      }
    },
  };
}

const NOW = Date.parse('2026-12-13T12:00:00.000Z');
const BASE_SUMMARY = {
  window: { since: '2026-12-10T12:00:00.000Z', until: '2026-12-13T12:00:00.000Z' },
  target: 'prod',
  topFailures: [],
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

  it('extracts prod failures and SLO breaches sorted by impact', () => {
    const summary = {
      ...BASE_SUMMARY,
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
      ['slo_breach', 'task_failure'],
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

  it('deduplicates provider API errors across volatile request_id, status prefix, and null JSON fields', () => {
    const issue5478 =
      'billing: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."},"request_id":"req_011Ci3VcpqcWa16XtPTxCrAw"}';
    const issue5479 =
      'billing: {"type":"error","error":{"details":null,"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."},"request_id":"req_011Ci31cG2eXyqDD7h8UfYCL" }';
    assert.equal(
      computeFingerprint('task_failure', normalizeFailureText(issue5478)),
      computeFingerprint('task_failure', normalizeFailureText(issue5479)),
    );

    const issue5480 =
      'invalid_request: 400 {"type":"error","error":{"type":"invalid_request_error","message":"messages.1.content.0: Invalid `signature` in `thinking` block."},"request_id":"req_011ChzxwaDwzZzbfs8427TZQ"}';
    const issue5481 =
      'invalid_request: 400 {"type":"error","error":{"type":"invalid_request_error","message":"messages.1.content.0: Invalid `signature` in `thinking` block."},"request_id":"req_011ChzsGqQqMEJm8dzuG6Xnq"}';
    assert.equal(
      computeFingerprint('task_failure', normalizeFailureText(issue5480)),
      computeFingerprint('task_failure', normalizeFailureText(issue5481)),
    );

    const openaiA =
      'provider: 500 {"error":{"message":"server error","param":null,"code":null},"requestId":"req_abc12345xyz9","id":"chatcmpl-9f8e7d6c5b4a"}';
    const openaiB =
      'provider: {"error":{"message":"server error"},"requestId":"req_zzz98765qwe1","id":"chatcmpl-1a2b3c4d5e6f"}';
    assert.equal(
      computeFingerprint('task_failure', normalizeFailureText(openaiA)),
      computeFingerprint('task_failure', normalizeFailureText(openaiB)),
    );

    const distinctError =
      'invalid_request: 400 {"type":"error","error":{"type":"invalid_request_error","message":"unexpected tool_use_id"},"request_id":"req_011ChzxwaDwzZzbfs8427TZQ"}';
    assert.notEqual(
      computeFingerprint('task_failure', normalizeFailureText(issue5480)),
      computeFingerprint('task_failure', normalizeFailureText(distinctError)),
    );
  });

  it('excludes external provider billing/credit exhaustion from auto:failure issues while keeping product failures', () => {
    const billingCases = [
      'billing: {"type":"error","error":{"details":null,"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits."},"request_id":"req_011Ci31cG2eXyqDD7h8UfYCL"}',
      'billing: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Your credit balance is too low to access the Anthropic API."},"request_id":"req_011Ci3VcpqcWa16XtPTxCrAw"}',
      'provider: 429 {"error":{"code":"insufficient_quota","message":"You exceeded your current quota, please check your plan and billing details."}}',
      'error: billing hard limit reached on account',
      'error: HTTP 402 Payment Required — add credits to continue',
    ];
    for (const text of billingCases) {
      assert.equal(isExternalBillingFailure(text), true, `expected billing exclusion for: ${text}`);
    }

    const productFailureCases = [
      'invalid_request: 400 {"type":"error","error":{"type":"invalid_request_error","message":"Invalid signature in thinking block"}}',
      'model_unavailable: Invalid params: Invalid value "swe-2-high" for config option "model"',
      'runtime_exited: exited (code 143)',
      'auth: 401 invalid_api_key',
      'rate_limited: 429 too many requests',
    ];
    for (const text of productFailureCases) {
      assert.equal(
        isExternalBillingFailure(text),
        false,
        `must not exclude actionable failure: ${text}`,
      );
    }

    const client = createFakeClient();
    const res = syncFailureIssues({
      summary: BASE_SUMMARY,
      rawData: {
        taskRuns: [
          {
            id: 'r-bill-1',
            at: NOW - 60_000,
            status: 'failed',
            title: '#34 Billing exhausted',
            failureText: billingCases[0],
            models: ['anthropic-ultra/claude-opus-5-5'],
          },
          {
            id: 'r-bill-2',
            at: NOW - 30_000,
            status: 'failed',
            title: '#43 Billing exhausted',
            failureText: billingCases[1],
            models: ['anthropic-ultra/claude-opus-5-5'],
          },
          {
            id: 'r-prod-1',
            at: NOW - 10_000,
            status: 'failed',
            title: '#44 Real product bug',
            failureText: productFailureCases[0],
            models: ['anthropic-ultra/claude-sonnet-5-5'],
          },
        ],
        coordRuns: [],
      },
      nowMs: NOW,
      client,
    });

    assert.equal(res.created.length, 1);
    assert.match(res.created[0].title, /invalid_request/);
    assert.equal(res.skippedExternalBilling, 2);
    assert.ok(formatFailureIntakeLines(res).some((l) => l.includes('skippedBilling=2')));
  });

  it('extracts and deduplicates soak_failure findings across repeated daily verify-stack runs (s213)', () => {
    const client = createFakeClient();
    const firstReport = {
      startedAt: '2026-12-15T01:00:00.000Z',
      finishedAt: '2026-12-15T01:05:00.000Z',
      mode: 'verify-stack',
      seed: 21301,
      stepsCompleted: 20,
      verdict: 'fail',
      findings: [
        {
          invariant: 'unhandled_error',
          step: 3,
          detail: 'server: HTTP 500 on /api/schedules at http://127.0.0.1:51111',
          reproCommand:
            'node scripts/ops/verify/agent-soak-fuzz.mjs --verify-stack --seed 21301 --max-steps 3',
        },
        {
          invariant: 'memory_growth_unbounded',
          step: 20,
          detail: 'Server RSS grew from 50.0 MB to 85.0 MB (1.70x > 1.5x)',
          reproCommand:
            'node scripts/ops/verify/agent-soak-fuzz.mjs --verify-stack --seed 21301 --max-steps 20',
        },
      ],
    };
    const secondReport = {
      ...firstReport,
      startedAt: '2026-12-16T01:00:00.000Z',
      finishedAt: '2026-12-16T01:05:00.000Z',
      seed: 21302,
      findings: [
        {
          invariant: 'unhandled_error',
          step: 9,
          detail: 'server: HTTP 500 on /api/schedules at http://127.0.0.1:62222',
          reproCommand:
            'node scripts/ops/verify/agent-soak-fuzz.mjs --verify-stack --seed 21302 --max-steps 9',
        },
        {
          invariant: 'memory_growth_unbounded',
          step: 20,
          detail: 'Server RSS grew from 52.0 MB to 91.0 MB (1.75x > 1.5x)',
          reproCommand:
            'node scripts/ops/verify/agent-soak-fuzz.mjs --verify-stack --seed 21302 --max-steps 20',
        },
      ],
    };

    const first = syncSoakFailureIssues({ report: firstReport, client, dryRun: false });
    assert.equal(first.created.length, 2);
    assert.equal(first.updated.length, 0);
    assert.ok(first.created.every((c) => c.kind === 'soak_failure'));

    const second = syncSoakFailureIssues({ report: secondReport, client, dryRun: false });
    assert.equal(second.created.length, 0);
    assert.equal(second.updated.length, 2);
    assert.equal(client.issues.length, 2);
  });
});

describe('failure intake regression semantics (Sentry model)', () => {
  const T1 = Date.parse('2026-12-17T07:37:00.000Z');
  const LAST_SEEN = Date.parse('2026-12-16T09:00:00.000Z');
  const failureRun = (at) => ({
    id: 'r1',
    at,
    status: 'failed',
    title: '#7 Task',
    failureText: 'runner lost the session mid-turn',
    models: ['flash'],
  });
  const summary = {
    ...BASE_SUMMARY,
    window: { since: '2026-12-15T00:00:00.000Z', until: '2026-12-18T00:30:00.000Z' },
  };
  const fingerprint = () =>
    extractFailureCauses({
      summary,
      rawData: { taskRuns: [failureRun(LAST_SEEN)], coordRuns: [] },
      nowMs: Date.parse('2026-12-18T00:31:00.000Z'),
    })[0].fingerprint;
  const closedIssue = (fp) => ({
    number: 5515,
    title: 'closed earlier',
    body: `<!-- cairn-auto-failure:v1 fingerprint=${fp} last_seen=2026-12-14T12:46:00.000Z -->\n- **Count:** 3`,
    state: 'closed',
    closedAt: new Date(T1).toISOString(),
    labels: [],
  });

  it('stays closed when the last occurrence predates the close, files a regression when newer', () => {
    const client = createFakeClient([closedIssue(fingerprint())]);
    const nowMs = Date.parse('2026-12-18T00:31:00.000Z');
    const quiet = syncFailureIssues({
      summary,
      rawData: { taskRuns: [failureRun(LAST_SEEN)], coordRuns: [] },
      nowMs,
      client,
    });
    assert.equal(quiet.created.length, 0);
    assert.equal(quiet.suppressed.length, 1);
    assert.equal(quiet.suppressed[0].closedIssue, 5515);
    assert.equal(client.calls.createIssue.length, 0);

    const regressed = syncFailureIssues({
      summary,
      rawData: { taskRuns: [failureRun(T1 + 60_000)], coordRuns: [] },
      nowMs,
      client,
    });
    assert.equal(regressed.created.length, 1);
    assert.equal(regressed.created[0].regressionOf, 5515);
    assert.match(client.calls.createIssue[0].title, /\[regression\]/);
    assert.match(client.calls.createIssue[0].body, /Regression of:\*\* #5515/);
  });

  it('closes a recovered SLO breach immediately but keeps a current one open', () => {
    const sloSummary = (breaches) => ({
      ...BASE_SUMMARY,
      productionSlos: { ok: breaches.length === 0, breaches },
    });
    const breach = [{ slo: 'task_success_rate', actual: '66.3%', threshold: '>= 85%' }];
    const client = createFakeClient();
    const filed = syncFailureIssues({ summary: sloSummary(breach), nowMs: NOW, client });
    assert.equal(filed.created.length, 1);

    const still = syncFailureIssues({ summary: sloSummary(breach), nowMs: NOW + 1000, client });
    assert.equal(still.closed.length, 0);
    assert.equal(still.updated.length, 1);

    const recovered = syncFailureIssues({ summary: sloSummary([]), nowMs: NOW + 2000, client });
    assert.equal(recovered.closed.length, 1);
    assert.equal(client.issues[0].state, 'closed');
  });
});

describe('syncSoakFailureIssues native Bug type, Priority, and default repo (#8845)', () => {
  it('defaults DEFAULT_REPO to cairn-workspace/cairn and sets Bug type and Priority on soak auto-issues', () => {
    assert.equal(DEFAULT_REPO, 'cairn-workspace/cairn');
    assert.equal(DEFAULT_AUTO_FAILURE_ISSUE_TYPE, 'Bug');
    const client = createFakeClient();
    const report = {
      startedAt: '2026-12-30T00:00:00.000Z',
      finishedAt: '2026-12-30T00:05:00.000Z',
      seed: 42,
      stepsCompleted: 12,
      verdict: 'fail',
      findings: [
        {
          invariant: 'server_crash',
          step: 3,
          detail: 'crash: server exited unexpectedly',
          reproCommand:
            'node scripts/ops/verify/agent-soak-fuzz.mjs --verify-stack --seed 42 --max-steps 3',
        },
      ],
    };
    const res = syncSoakFailureIssues({ report, client, dryRun: false });
    assert.equal(res.repo, 'cairn-workspace/cairn');
    assert.equal(client.calls.createIssue.length, 1);
    assert.equal(client.calls.createIssue[0].type, 'Bug');
    assert.equal(client.calls.createIssue[0].priority, 'P1');
    assert.equal(res.created[0].type, 'Bug');
    assert.equal(res.created[0].priority, 'P1');
  });

  it('createGhIssueClient creates issues via GraphQL with issueTypeId and Priority issueFields', () => {
    const ghCalls = [];
    const client = createGhIssueClient('cairn-workspace/cairn', {
      runGh: (args, options = {}) => {
        ghCalls.push({ args, input: options.input ? JSON.parse(options.input) : null });
        if (args[0] === 'api' && args[1] === 'graphql') {
          const payload = JSON.parse(options.input);
          if (payload.query.includes('issueTypes')) {
            return JSON.stringify({
              data: {
                repository: {
                  id: 'R_1',
                  issueTypes: { nodes: [{ id: 'IT_BUG', name: 'Bug' }] },
                  labels: { nodes: [{ id: 'L_AF', name: AUTO_FAILURE_LABEL }] },
                },
                organization: {
                  issueFields: {
                    nodes: [
                      {
                        id: 'F_PRI',
                        name: 'Priority',
                        options: [
                          { id: 'OPT_P1', name: 'P1' },
                          { id: 'OPT_P2', name: 'P2' },
                        ],
                      },
                    ],
                  },
                },
              },
            });
          }
          return JSON.stringify({
            data: {
              createIssue: {
                issue: {
                  number: 9001,
                  url: 'https://github.com/cairn-workspace/cairn/issues/9001',
                },
              },
            },
          });
        }
        return '';
      },
    });
    const created = client.createIssue({
      title: '[auto:failure][soak_failure] server crash',
      body: 'body',
      labels: [AUTO_FAILURE_LABEL],
      type: 'Bug',
      priority: 'P1',
    });
    assert.equal(created.number, 9001);
    assert.equal(created.url, 'https://github.com/cairn-workspace/cairn/issues/9001');
    const mutationCall = ghCalls.find((c) => c.input?.query?.includes('createIssue'));
    assert.ok(mutationCall);
    assert.equal(mutationCall.input.variables.input.issueTypeId, 'IT_BUG');
    assert.deepEqual(mutationCall.input.variables.input.issueFields, [
      { fieldId: 'F_PRI', singleSelectOptionId: 'OPT_P1' },
    ]);
    assert.deepEqual(mutationCall.input.variables.input.labelIds, ['L_AF']);
  });
});
