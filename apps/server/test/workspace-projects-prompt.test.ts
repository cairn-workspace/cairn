import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import { project } from '../src/db/schema.js';
import {
  COORDINATOR_PROTOCOL_PROMPT,
  DEFAULT_COORDINATOR_REANCHOR_NOTE,
  TURN_CLOSING_PROMPT,
} from '../src/prompts/coordinator.js';
import { defaultAppendSystemPromptLoader } from '../src/runtime/coordinator/oar-coordinator-supervisor/prompts.js';
import { formatWorkspaceProjectsPromptSection } from '../src/state/projects/project-instructions.js';
import { bootServer, type TestServer } from './helpers.js';

let s: TestServer;

function insertProject(
  id: string,
  name: string,
  opts: { githubRepo?: string; archivedAt?: number | null } = {},
): void {
  s.db
    .insert(project)
    .values({
      id,
      teamId: s.team.id,
      name,
      ...(opts.githubRepo !== undefined ? { repoKind: 'github', githubRepo: opts.githubRepo } : {}),
      ...(opts.archivedAt !== undefined ? { archivedAt: opts.archivedAt } : {}),
    })
    .run();
}

beforeEach(() => {
  s = bootServer();
});

afterEach(() => {
  s.dispose();
});

describe('formatWorkspaceProjectsPromptSection', () => {
  test('returns empty string when the team has no active projects', () => {
    expect(formatWorkspaceProjectsPromptSection(s.db, s.team.id, null)).toBe('');
  });

  test('lists active non-archived projects factually on global threads', () => {
    insertProject('proj-order', 'order-svc', { githubRepo: 'acme/order-svc' });
    insertProject('proj-auth', 'auth-svc', { githubRepo: 'acme/auth-svc' });
    insertProject('proj-legacy', 'legacy-svc', {
      githubRepo: 'acme/legacy-svc',
      archivedAt: Date.now(),
    });

    const section = formatWorkspaceProjectsPromptSection(s.db, s.team.id, null);
    expect(section).toContain('## Workspace Projects');
    expect(section).toContain('Thread scope: global (no project bound)');
    expect(section).toContain('- `auth-svc` (acme/auth-svc)');
    expect(section).toContain('- `order-svc` (acme/order-svc)');
    expect(section).not.toContain('legacy-svc');
    expect(section.indexOf('auth-svc')).toBeLessThan(section.indexOf('order-svc'));
  });

  test('reports bound thread scope when projectId is set', () => {
    insertProject('proj-auth', 'auth-svc', { githubRepo: 'acme/auth-svc' });
    insertProject('proj-order', 'order-svc', { githubRepo: 'acme/order-svc' });

    const section = formatWorkspaceProjectsPromptSection(s.db, s.team.id, 'proj-auth');
    expect(section).toContain('## Thread Scope');
    expect(section).toContain('Bound to project `auth-svc` (id: `proj-auth`)');
    expect(section).not.toContain('order-svc');
  });

  test('defaultAppendSystemPromptLoader exposes workspace projects and invalidates cache on project changes', async () => {
    const loader = defaultAppendSystemPromptLoader(s.db);
    const emptyPrompt = await loader({
      teamId: s.team.id,
      threadId: 'thread-global',
      projectId: null,
    });
    expect(emptyPrompt).not.toContain('## Workspace Projects');

    insertProject('proj-pay', 'payments-api', { githubRepo: 'acme/payments-api' });
    const oneProjectPrompt = await loader({
      teamId: s.team.id,
      threadId: 'thread-global',
      projectId: null,
    });
    expect(oneProjectPrompt).toContain('## Workspace Projects');
    expect(oneProjectPrompt).toContain('- `payments-api` (acme/payments-api)');

    const cachedPrompt = await loader({
      teamId: s.team.id,
      threadId: 'thread-global',
      projectId: null,
    });
    expect(cachedPrompt).toBe(oneProjectPrompt);

    insertProject('proj-bill', 'billing-api', { githubRepo: 'acme/billing-api' });
    const twoProjectsPrompt = await loader({
      teamId: s.team.id,
      threadId: 'thread-global',
      projectId: null,
    });
    expect(twoProjectsPrompt).toContain('- `billing-api` (acme/billing-api)');
    expect(twoProjectsPrompt).toContain('- `payments-api` (acme/payments-api)');
  });

  test('COORDINATOR_PROTOCOL_PROMPT includes concise English principles for scoping and multi-project threads', () => {
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('read-only research/scoping task');
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('multiple projects');
  });

  test('does not leak localPath for local projects in Coordinator workspace prompt', () => {
    const secretLocalPath = '/tmp/secret-owner-checkout/my-local-app';
    s.db
      .insert(project)
      .values({
        id: 'proj-local-secret',
        teamId: s.team.id,
        name: 'my-local-app',
        repoKind: 'local',
        localPath: secretLocalPath,
      })
      .run();

    const section = formatWorkspaceProjectsPromptSection(s.db, s.team.id, null);
    expect(section).toContain('- `my-local-app` (local)');
    expect(section).not.toContain(secretLocalPath);
  });

  test('forbids Coordinator from inspecting or editing repo files directly when dispatch fails', () => {
    expect(COORDINATOR_PROTOCOL_PROMPT).toMatch(/never inspect or edit repository files directly/i);
    expect(DEFAULT_COORDINATOR_REANCHOR_NOTE).toMatch(/dispatch_task.*fails/i);
  });

  test('instructs Coordinator to persist durable project delivery rules via update_project', () => {
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('update_project');
    expect(COORDINATOR_PROTOCOL_PROMPT).toMatch(/never just acknowledge|before confirming/i);
  });

  test('instructs Coordinator to persist standing preferences and repo rules immediately via memory_write', () => {
    expect(COORDINATOR_PROTOCOL_PROMPT).toMatch(
      /memory_write.*same turn|immediately.*memory_write/i,
    );
    expect(COORDINATOR_PROTOCOL_PROMPT).toMatch(/global.*project|cross-project.*project/i);
    expect(COORDINATOR_PROTOCOL_PROMPT).toMatch(/one-off|temporary/i);
  });

  test('TURN_CLOSING_PROMPT guides ReplyUi tags alongside widget for structured comparisons', () => {
    expect(TURN_CLOSING_PROMPT).toMatch(/ReplyUi/i);
    expect(TURN_CLOSING_PROMPT).toContain('<Table>');
    expect(TURN_CLOSING_PROMPT).toContain('```widget');
  });

  test('parks offline-machine waits via dispatch_task and forbids English pre-tool narration and raw phase jargon', () => {
    expect(COORDINATOR_PROTOCOL_PROMPT).toMatch(/wait for an offline machine.*dispatch_task/i);
    expect(COORDINATOR_PROTOCOL_PROMPT).toMatch(
      /call tools silently first with zero text beforehand/i,
    );
    expect(COORDINATOR_PROTOCOL_PROMPT).toMatch(/no raw internal phase terms/i);
    expect(COORDINATOR_PROTOCOL_PROMPT).toContain('scope: "global"');
  });
});
