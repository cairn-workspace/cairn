import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseTriggerYamlFile } from '@cairn/shared';
import { eq } from 'drizzle-orm';
import { afterEach, describe, expect, test } from 'vitest';
import { automationRun, chiefThread, project, schedule } from '../src/db/schema.js';
import {
  asRecord,
  asString,
  normalizeExternalEvent,
} from '../src/state/schedules/event-trigger-normalize.js';
import {
  ingestExternalEventTrigger,
  listEventDeliveryLogs,
} from '../src/state/schedules/event-triggers.js';
import { syncProjectTriggersFromRepo } from '../src/state/schedules/triggers-as-code.js';
import { bootServer, insertMachine, postProject, req, type TestServer } from './helpers.js';

const servers: TestServer[] = [];
const tempDirs: string[] = [];

function boot() {
  const s = bootServer();
  insertMachine(s);
  servers.push(s);
  return s;
}

function makeTempDir() {
  const dir = mkdtempSync(join(tmpdir(), 'cairn-triggers-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (servers.length > 0) servers.pop()?.dispose();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) rmSync(dir, { recursive: true, force: true });
  }
});

async function setupProjectAndTodo(
  s: TestServer,
  opts: { name?: string; githubRepo?: string; localPath?: string } = {},
) {
  const projectId = await postProject(s.app, opts.name ?? 'proj-events');
  if (opts.githubRepo !== undefined || opts.localPath !== undefined) {
    s.db
      .update(project)
      .set({
        ...(opts.githubRepo !== undefined ? { githubRepo: opts.githubRepo } : {}),
        ...(opts.localPath !== undefined ? { localPath: opts.localPath } : {}),
      })
      .where(eq(project.id, projectId))
      .run();
  }
  const todoRes = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
    title: 'Event target todo',
    spec: 'Handle incoming event trigger',
  });
  const { id: todoId } = (await todoRes.json()) as { id: string };
  return { projectId, todoId };
}

function insertProjectCoordinatorThread(s: TestServer, projectId: string, id = 'thread-event-1') {
  const now = Date.now();
  s.db
    .insert(chiefThread)
    .values({
      id,
      chiefId: `chief-${id}`,
      userId: s.user.id,
      teamId: s.team.id,
      projectId,
      title: 'Project Coordinator',
      createdAt: now,
      updatedAt: now,
      sessionId: `sess-${id}`,
      sessionOpenedAt: now,
      archivedAt: null,
    })
    .run();
  return id;
}

describe('event triggers: GitHub, Slack, WeChat, Linear routing and filters', () => {
  test('routes a GitHub issue labeled auto-fix to matching schedule and logs routed delivery', async () => {
    const s = boot();
    const { todoId } = await setupProjectAndTodo(s, { githubRepo: 'acme/cairn' });

    const createRes = await req(s.app, 'POST', '/api/schedules', {
      todoId,
      kind: 'event',
      prompt: 'Auto-fix labeled GitHub issue',
      triggerSpec: {
        source: 'github',
        topic: 'github.issue',
        rules: {
          label: 'auto-fix',
          from_users: ['octocat'],
          pattern: 'crash|regression',
          exclude_contains: ['wontfix'],
        },
      },
    });
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { id: string };

    const payload = {
      action: 'labeled',
      repository: { full_name: 'acme/cairn' },
      sender: { login: 'octocat' },
      issue: {
        number: 42,
        title: 'Server crash on boot',
        body: 'Stack trace attached',
        labels: [{ name: 'auto-fix' }, { name: 'bug' }],
        user: { login: 'octocat' },
      },
    };
    const res = await s.app.request('/api/webhook/events/github', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'issues',
        'x-github-delivery': 'gh-deliv-1',
      },
      body: JSON.stringify(payload),
    });
    expect(res.status).toBe(202);
    const body = (await res.json()) as {
      status: string;
      reason: string | null;
      routedScheduleIds: string[];
    };
    expect(body.status).toBe('routed');
    expect(body.reason).toBeNull();
    expect(body.routedScheduleIds).toEqual([created.id]);

    const row = s.db.select().from(schedule).where(eq(schedule.id, created.id)).get();
    expect(row?.nextRunAt).not.toBeNull();

    const replay = await s.app.request('/api/webhook/events/github', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'issues',
        'x-github-delivery': 'gh-deliv-1',
      },
      body: JSON.stringify(payload),
    });
    expect(((await replay.json()) as { status: string }).status).toBe('duplicate');
  });

  test('records unrouted delivery reasons: no_project_route, no_trigger_for_source, trigger_filters_rejected, configuration_unavailable', async () => {
    const s = boot();
    const { projectId, todoId } = await setupProjectAndTodo(s, { githubRepo: 'acme/cairn' });

    const noProjRes = await s.app.request('/api/webhook/events/github', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'issues',
        'x-github-delivery': 'gh-no-proj',
      },
      body: JSON.stringify({
        repository: { full_name: 'unknown/repo' },
        sender: { login: 'octocat' },
        issue: { title: 'Hello', body: '', labels: [] },
      }),
    });
    expect(noProjRes.status).toBe(202);
    expect((await noProjRes.json()) as { status: string; reason: string }).toMatchObject({
      status: 'unrouted',
      reason: 'no_project_route',
    });

    const noTrigRes = await s.app.request('/api/webhook/events/linear', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'linear-delivery': 'lin-no-trig' },
      body: JSON.stringify({
        type: 'Issue',
        projectId,
        actor: { name: 'alice' },
        data: { title: 'Linear bug', description: 'Fix me', labels: [{ name: 'auto-fix' }] },
      }),
    });
    expect(noTrigRes.status).toBe(202);
    expect((await noTrigRes.json()) as { status: string; reason: string }).toMatchObject({
      status: 'unrouted',
      reason: 'no_trigger_for_source',
    });

    await req(s.app, 'POST', '/api/schedules', {
      todoId,
      kind: 'event',
      prompt: 'Fix issues',
      triggerSpec: {
        source: 'github',
        topic: 'github.issue',
        rules: { label: 'auto-fix', exclude_contains: ['do-not-run'] },
      },
    });

    const filterRejRes = await s.app.request('/api/webhook/events/github', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-github-event': 'issues',
        'x-github-delivery': 'gh-filter-rej',
      },
      body: JSON.stringify({
        repository: { full_name: 'acme/cairn' },
        sender: { login: 'octocat' },
        issue: { title: 'Please skip do-not-run', body: '', labels: [{ name: 'auto-fix' }] },
      }),
    });
    expect(filterRejRes.status).toBe(202);
    expect((await filterRejRes.json()) as { status: string; reason: string }).toMatchObject({
      status: 'unrouted',
      reason: 'trigger_filters_rejected',
    });

    const configUnavailable = ingestExternalEventTrigger(
      { db: s.db, hub: s.hub },
      {
        teamId: s.team.id,
        projectId,
        source: 'slack',
        deliveryId: 'slack-bad-json',
        parseError: true,
        payload: '{invalid',
      },
    );
    expect(configUnavailable.status).toBe('unrouted');
    expect(configUnavailable.reason).toBe('configuration_unavailable');

    const logs = listEventDeliveryLogs(s.db, { teamId: s.team.id, limit: 10 });
    const reasons = logs.map((entry) => entry.reason);
    expect(reasons).toContain('no_project_route');
    expect(reasons).toContain('no_trigger_for_source');
    expect(reasons).toContain('trigger_filters_rejected');
    expect(reasons).toContain('configuration_unavailable');

    const activityRes = await req(s.app, 'GET', '/api/schedules/activity');
    expect(activityRes.status).toBe(200);
    const activity = (await activityRes.json()) as {
      runs: unknown[];
      deliveries: Array<{ reason: string | null }>;
    };
    expect(activity.deliveries.length).toBeGreaterThanOrEqual(4);
  });

  test('the activity of one schedule holds only its own runs', async () => {
    const s = boot();
    const { projectId } = await setupProjectAndTodo(s, { githubRepo: 'acme/cairn' });
    const ids: string[] = [];
    for (const prompt of ['first', 'second']) {
      const todo = await req(s.app, 'POST', `/api/projects/${projectId}/todos`, {
        title: prompt,
        spec: prompt,
      });
      const { id: todoId } = (await todo.json()) as { id: string };
      const res = await req(s.app, 'POST', '/api/schedules', {
        todoId,
        kind: 'cron',
        cron: '0 9 * * *',
        prompt,
      });
      expect(res.status).toBe(201);
      const { id } = (await res.json()) as { id: string };
      ids.push(id);
      s.db
        .insert(automationRun)
        .values({
          id: `run-${id}`,
          scheduleId: id,
          teamId: s.team.id,
          triggerKind: 'schedule',
          status: 'completed',
          createdAt: Date.now(),
        })
        .run();
    }
    const res = await req(s.app, 'GET', `/api/schedules/activity?scheduleId=${ids[0]}`);
    const { runs } = (await res.json()) as { runs: Array<{ scheduleId: string }> };
    expect(runs.map((run) => run.scheduleId)).toEqual([ids[0]]);
  });

  test('routes Slack and WeChat @coordinator mentions and Linear webhooks', async () => {
    const s = boot();
    const { projectId } = await setupProjectAndTodo(s, { githubRepo: 'acme/cairn' });
    const threadId = insertProjectCoordinatorThread(s, projectId);

    for (const spec of [
      {
        prompt: 'Respond to Slack mention',
        triggerSpec: {
          source: 'slack' as const,
          topic: 'slack.mention' as const,
          rules: { from_users: ['U123'], pattern: 'deploy' },
        },
      },
      {
        prompt: 'Respond to WeChat mention',
        triggerSpec: {
          source: 'wechat' as const,
          topic: 'wechat.mention' as const,
          rules: { from_users: ['wx_alice'] },
        },
      },
      {
        prompt: 'Handle Linear issue',
        triggerSpec: {
          source: 'linear' as const,
          topic: 'linear.issue' as const,
          rules: { label: 'urgent' },
        },
      },
    ]) {
      const res = await req(s.app, 'POST', '/api/schedules', {
        chiefThreadId: threadId,
        kind: 'event',
        ...spec,
      });
      expect(res.status).toBe(201);
    }

    const slackRes = await s.app.request(`/api/webhook/events/slack?projectId=${projectId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        event_id: 'Ev-1',
        event: { type: 'app_mention', user: 'U123', text: '@coordinator please deploy staging' },
      }),
    });
    expect(((await slackRes.json()) as { status: string }).status).toBe('routed');

    const wechatRes = await s.app.request(`/api/webhook/events/wechat?projectId=${projectId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        msg_id: 'wx-1',
        from_user: 'wx_alice',
        content: '@coordinator check build status',
      }),
    });
    expect(((await wechatRes.json()) as { status: string }).status).toBe('routed');

    const linearRes = await s.app.request(`/api/webhook/events/linear?projectId=${projectId}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'linear-delivery': 'lin-1' },
      body: JSON.stringify({
        type: 'Issue',
        actor: { name: 'bob' },
        data: { title: 'Outage', description: 'Prod down', labels: [{ name: 'urgent' }] },
      }),
    });
    expect(((await linearRes.json()) as { status: string }).status).toBe('routed');
  });
});

describe('triggers-as-code (.cairn/triggers/*.yml)', () => {
  test('parses valid trigger YAML and rejects invalid regex or missing fields', () => {
    const ok = parseTriggerYamlFile(
      [
        'source: github',
        'topic: github.issue',
        'prompt: Fix labeled issue',
        'rules:',
        '  label: auto-fix',
        '  from_users:',
        '    - octocat',
        '  exclude_contains:',
        '    - draft',
      ].join('\n'),
      'auto-fix.yml',
    );
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.trigger.source).toBe('github');
      expect(ok.trigger.rules?.label).toBe('auto-fix');
    }

    const bad = parseTriggerYamlFile(
      ['source: github', 'prompt: Bad regex', 'rules:', '  pattern: "(a+)+$"'].join('\n'),
      'bad.yml',
    );
    expect(bad.ok).toBe(false);
  });

  test('syncs .cairn/triggers/*.yml into Server schedules and disables removed files', async () => {
    const s = boot();
    const repoDir = makeTempDir();
    const triggersDir = join(repoDir, '.cairn', 'triggers');
    mkdirSync(triggersDir, { recursive: true });
    writeFileSync(
      join(triggersDir, 'github-autofix.yml'),
      [
        'source: github',
        'topic: github.issue',
        'prompt: Investigate and fix issue',
        'rules:',
        '  label: auto-fix',
      ].join('\n'),
    );

    const { projectId } = await setupProjectAndTodo(s, {
      githubRepo: 'acme/cairn-sync',
      localPath: repoDir,
    });
    insertProjectCoordinatorThread(s, projectId, 'thread-sync-1');

    const first = syncProjectTriggersFromRepo(
      { db: s.db, hub: s.hub },
      { teamId: s.team.id, projectId, createdBy: s.user.id },
    );
    expect(first.created).toBe(1);
    expect(first.updated).toBe(0);
    expect(first.disabled).toBe(0);
    expect(first.errors).toEqual([]);

    writeFileSync(
      join(triggersDir, 'github-autofix.yml'),
      [
        'source: github',
        'topic: github.issue',
        'prompt: Updated prompt for issue',
        'rules:',
        '  label: urgent-fix',
      ].join('\n'),
    );

    const second = syncProjectTriggersFromRepo(
      { db: s.db, hub: s.hub },
      { teamId: s.team.id, projectId, createdBy: s.user.id },
    );
    expect(second.created).toBe(0);
    expect(second.updated).toBe(1);

    rmSync(join(triggersDir, 'github-autofix.yml'));
    const thirdRes = await req(s.app, 'POST', `/api/projects/${projectId}/triggers/sync`, {});
    expect(thirdRes.status).toBe(200);
    const third = (await thirdRes.json()) as { disabled: number };
    expect(third.disabled).toBe(1);
  });
});

describe('event-trigger-normalize edge cases', () => {
  test('asRecord and asString filter non-objects, arrays, non-strings, and blanks', () => {
    expect(asRecord(null)).toEqual({});
    expect(asRecord(['a'])).toEqual({});
    expect(asRecord('text')).toEqual({});
    expect(asRecord({ ok: 1 })).toEqual({ ok: 1 });

    expect(asString(42)).toBeNull();
    expect(asString('   ')).toBeNull();
    expect(asString('  hello  ')).toBe('hello');
  });

  test('normalizes GitHub issues labels (strings + objects), fallback summary, and pull_request topic', () => {
    const issueWithTitle = normalizeExternalEvent(
      {
        source: 'github',
        headers: { 'x-github-event': 'issues' },
        payload: {
          repository: { full_name: 'acme/demo' },
          sender: { login: 'octo' },
          issue: {
            title: 'Fix auth leak',
            body: 'Details here',
            labels: ['  p1 ', '   ', { name: ' auto-fix ' }, { name: '  ' }, 123],
          },
        },
      },
      'del-gh-1',
    );
    expect(issueWithTitle.topic).toBe('github.issue');
    expect(issueWithTitle.labels).toEqual(['p1', 'auto-fix']);
    expect(issueWithTitle.summary).toBe('Fix auth leak');

    const issueWithoutTitle = normalizeExternalEvent(
      {
        source: 'github',
        headers: { 'x-github-event': 'issues' },
        payload: {
          repository: { full_name: 'acme/demo' },
          issue: { title: '   ', body: '' },
        },
      },
      'del-gh-2',
    );
    expect(issueWithoutTitle.summary).toBe('GitHub issue event on acme/demo');

    const prEvent = normalizeExternalEvent(
      {
        source: 'github',
        headers: { 'x-github-event': 'pull_request' },
        payload: {
          repository: { full_name: 'acme/demo' },
          pull_request: { title: 'Add feature', body: 'PR body', labels: [{ name: 'ready' }] },
        },
      },
      'del-gh-3',
    );
    expect(prEvent.topic).toBe('github.pull_request');
    expect(prEvent.labels).toEqual(['ready']);
    expect(prEvent.summary).toBe('Add feature');
  });
});
