import { sql } from 'drizzle-orm';
import { describe, expect, it, onTestFinished } from 'vitest';
import { chiefMessage, project } from '../src/db/schema.js';
import { nowMs } from '../src/lib/ids.js';
import { oarStreamStoreOf } from '../src/routes/oar-streams.js';
import {
  coordinatorThreadRow,
  ensureChief,
} from '../src/services/coordinator/coordinator-store.js';
import { buildCoordinatorMcpTools } from '../src/services/coordinator/oar-coordinator-mcp.js';
import { renderUserTurnRoutingContext } from '../src/services/coordinator/user-turn-routing.js';
import { bootServer } from './helpers.js';

function seedProject(
  s: ReturnType<typeof bootServer>,
  id: string,
  name: string,
  repositories?: readonly { readonly owner?: string; readonly name?: string }[],
): void {
  s.db
    .insert(project)
    .values({
      id,
      teamId: s.team.id,
      name,
    })
    .run();
  if (repositories) {
    s.db.run(
      sql`UPDATE project SET repositories = ${JSON.stringify(repositories)} WHERE id = ${id}`,
    );
  }
}

describe('renderUserTurnRoutingContext', () => {
  it('flags multi-project ambiguity on a global thread when no project is named', () => {
    const s = bootServer();
    onTestFinished(() => s.dispose());
    seedProject(s, 'proj-auth', 'auth-svc');
    seedProject(s, 'proj-order', 'order-svc');

    const rendered = renderUserTurnRoutingContext(s.db, '把超时重试加上', {
      teamId: s.team.id,
      threadId: 'chief-global-1',
      projectId: null,
    });

    expect(rendered).toContain('[workspace_routing_state]');
    expect(rendered).toContain('auth-svc');
    expect(rendered).toContain('order-svc');
    expect(rendered).toContain('ask_user');
    expect(rendered).toContain('dispatch_task');
  });

  it('stays unchanged when the prompt explicitly names a candidate project', () => {
    const s = bootServer();
    onTestFinished(() => s.dispose());
    seedProject(s, 'proj-auth', 'auth-svc');
    seedProject(s, 'proj-order', 'order-svc');

    const prompt = '给 auth-svc 把超时重试加上';
    const rendered = renderUserTurnRoutingContext(s.db, prompt, {
      teamId: s.team.id,
      threadId: 'chief-global-2',
      projectId: null,
    });

    expect(rendered).toBe(prompt);
  });

  it('stays unchanged on a project-bound channel thread', () => {
    const s = bootServer();
    onTestFinished(() => s.dispose());
    seedProject(s, 'proj-auth', 'auth-svc');
    seedProject(s, 'proj-order', 'order-svc');

    const prompt = '把超时重试加上';
    const rendered = renderUserTurnRoutingContext(s.db, prompt, {
      teamId: s.team.id,
      threadId: 'chief-proj-auth',
      projectId: 'proj-auth',
    });

    expect(rendered).toBe(prompt);
  });

  it('stays unchanged when prior thread history already mentions a candidate project', () => {
    const s = bootServer();
    onTestFinished(() => s.dispose());
    seedProject(s, 'proj-auth', 'auth-svc');
    seedProject(s, 'proj-order', 'order-svc');

    const chiefDeps = { db: s.db, user: s.user, hub: s.hub };
    const chiefRow = ensureChief(chiefDeps, s.team.id);
    const threadId = coordinatorThreadRow(chiefDeps, chiefRow).id;
    s.db
      .insert(chiefMessage)
      .values({
        id: 'msg-prior-1',
        threadId,
        role: 'user',
        content: JSON.stringify('先看下 order-svc 的接口超时配置'),
        createdAt: nowMs() - 1000,
      })
      .run();

    const prompt = '把超时重试加上';
    const rendered = renderUserTurnRoutingContext(s.db, prompt, {
      teamId: s.team.id,
      threadId,
      projectId: null,
    });

    expect(rendered).toBe(prompt);
  });

  it('flags broad underspecified refactor requests for read-only research dispatch', () => {
    const s = bootServer();
    onTestFinished(() => s.dispose());
    seedProject(s, 'proj-pay', 'payments-api');

    const rendered = renderUserTurnRoutingContext(s.db, '重构一下支付模块', {
      teamId: s.team.id,
      threadId: 'chief-pay-1',
      projectId: null,
    });

    expect(rendered).toContain('[request_scope_state]');
    expect(rendered).toContain('payments-api');
    expect(rendered).toContain('只读');
    expect(rendered).toContain('dispatch_task');
  });

  it('flags English broad refactor requests on a known project', () => {
    const s = bootServer();
    onTestFinished(() => s.dispose());
    seedProject(s, 'proj-pay', 'payments-api');

    const rendered = renderUserTurnRoutingContext(s.db, 'refactor the payment module', {
      teamId: s.team.id,
      threadId: 'chief-pay-en',
      projectId: null,
    });

    expect(rendered).toContain('[request_scope_state]');
    expect(rendered).toContain('payments-api');
  });

  it('stays unchanged for clear narrow fixes and refactors with concrete file paths', () => {
    const s = bootServer();
    onTestFinished(() => s.dispose());
    seedProject(s, 'proj-docs', 'docs-site');

    const clearFix = '在 docs-site 项目把 README.md 页脚版权年份从 2025 改成 2026';
    expect(
      renderUserTurnRoutingContext(s.db, clearFix, {
        teamId: s.team.id,
        threadId: 'chief-docs-1',
        projectId: null,
      }),
    ).toBe(clearFix);

    const concreteRefactor = '重构 src/payments/checkout.ts 把重试逻辑抽成独立函数';
    expect(
      renderUserTurnRoutingContext(s.db, concreteRefactor, {
        teamId: s.team.id,
        threadId: 'chief-docs-2',
        projectId: null,
      }),
    ).toBe(concreteRefactor);
  });

  it('does not treat task-control commands referencing a refactor task as broad refactor requests', () => {
    const s = bootServer();
    onTestFinished(() => s.dispose());
    seedProject(s, 'proj-billing', 'billing-svc');

    const stopCmd = '停掉 billing-svc 重构账单对账那个任务';
    expect(
      renderUserTurnRoutingContext(s.db, stopCmd, {
        teamId: s.team.id,
        threadId: 'chief-billing-1',
        projectId: null,
      }),
    ).toBe(stopCmd);
  });

  it('keeps dispatch_task read-only research guidance within the 860-char description budget', () => {
    const s = bootServer();
    onTestFinished(() => s.dispose());
    const tools = buildCoordinatorMcpTools({
      db: s.db,
      store: oarStreamStoreOf(s.ctx),
      machineHub: s.machineHub,
      secretBox: s.secretBox,
      hub: s.hub,
      user: s.user,
      teamId: s.team.id,
      sessionId: 'coord-session-routing-budget',
      attachmentsDir: s.attachmentsDir,
    });
    const dispatch = tools.find((tool) => tool.name === 'dispatch_task');
    expect(dispatch).toBeDefined();
    expect((dispatch?.description ?? '').length).toBeLessThanOrEqual(860);
    expect(dispatch?.description ?? '').toMatch(/research|audit|scope/i);
  });

  it('resolves two-character project names, four-character ids, explicit project markers, and CJK names', () => {
    const s = bootServer();
    onTestFinished(() => s.dispose());
    seedProject(s, 'p1', 'ui');
    seedProject(s, 'auth', 'Identity Service');
    seedProject(s, 'p3', '支付系统');

    const shortNamePrompt = 'fix ui header spacing';
    expect(
      renderUserTurnRoutingContext(s.db, shortNamePrompt, {
        teamId: s.team.id,
        threadId: 'chief-alias-short',
        projectId: null,
      }),
    ).toBe(shortNamePrompt);

    const fourCharIdPrompt = 'update auth retry policy';
    expect(
      renderUserTurnRoutingContext(s.db, fourCharIdPrompt, {
        teamId: s.team.id,
        threadId: 'chief-alias-id',
        projectId: null,
      }),
    ).toBe(fourCharIdPrompt);

    const markerPrompt = '把超时重试加上 (project:p1)';
    expect(
      renderUserTurnRoutingContext(s.db, markerPrompt, {
        teamId: s.team.id,
        threadId: 'chief-alias-marker',
        projectId: null,
      }),
    ).toBe(markerPrompt);

    const cjkPrompt = '给支付系统加上幂等校验';
    expect(
      renderUserTurnRoutingContext(s.db, cjkPrompt, {
        teamId: s.team.id,
        threadId: 'chief-alias-cjk',
        projectId: null,
      }),
    ).toBe(cjkPrompt);
  });

  it('matches repository aliases while ignoring incomplete repository metadata', () => {
    const s = bootServer();
    onTestFinished(() => s.dispose());
    seedProject(s, 'p1', 'alpha-svc', [
      { owner: 'acme' },
      { owner: 'acme', name: '' },
      { owner: 'acme', name: 'pay-core' },
    ]);
    seedProject(s, 'p2', 'beta-svc');

    const repoPrompt = 'update acme/pay-core retry logic';
    expect(
      renderUserTurnRoutingContext(s.db, repoPrompt, {
        teamId: s.team.id,
        threadId: 'chief-repo-full',
        projectId: null,
      }),
    ).toBe(repoPrompt);

    const partialRepoPrompt = 'check acme/ status';
    const rendered = renderUserTurnRoutingContext(s.db, partialRepoPrompt, {
      teamId: s.team.id,
      threadId: 'chief-repo-partial',
      projectId: null,
    });
    expect(rendered).toContain('[workspace_routing_state]');
  });
});
