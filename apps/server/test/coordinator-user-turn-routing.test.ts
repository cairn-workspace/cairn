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

function seedProject(s: ReturnType<typeof bootServer>, id: string, name: string): void {
  s.db
    .insert(project)
    .values({
      id,
      teamId: s.team.id,
      name,
    })
    .run();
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
});
