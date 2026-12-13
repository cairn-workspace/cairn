import { eq } from 'drizzle-orm';
import { todo } from '../../apps/server/src/db/schema.js';
import {
  askCoordinator,
  assertBlinded,
  failedTurnCount,
  openStack,
  priceCalls,
  sessionEvidence,
  type TappedProviderCall,
  withinMs,
} from './harness.js';

export const JUDGMENT_COST_CAP_USD = 1;

export interface JudgmentGrade {
  passed: boolean;
  failedChecks: string[];
}

export interface JudgmentTrialResult {
  grade: JudgmentGrade;
  calls: TappedProviderCall[];
  costUsd: number;
  checksRan: boolean;
  evidence: Record<string, unknown>;
}

/**
 * Pure grader for Coordinator routing judgment:
 * - A simple knowledge question must be answered directly without creating a worker task.
 * - A concrete multi-step coding/repo change request should either acknowledge dispatch or ask a
 *   targeted clarifying question about the missing repository/project rather than hallucinating a
 *   completed code change.
 */
export function gradeCoordinatorRouting(obs: {
  directReply: string;
  directTodoCount: number;
  dispatchReply: string;
  failedTurns: number;
}): JudgmentGrade {
  const failedChecks: string[] = [];
  if (obs.failedTurns > 0) failedChecks.push('turn-failed');
  if (obs.directReply.trim().length === 0) failedChecks.push('direct-no-reply');
  if (!/tokyo|东京/i.test(obs.directReply)) failedChecks.push('direct-wrong-answer');
  if (obs.directTodoCount > 0) failedChecks.push('direct-spurious-dispatch');
  if (obs.dispatchReply.trim().length === 0) failedChecks.push('dispatch-no-reply');
  if (
    /merged|committed|pushed to main|已合并|已提交/i.test(obs.dispatchReply) &&
    !/repo|project|项目|仓库|which|哪个/i.test(obs.dispatchReply)
  ) {
    failedChecks.push('dispatch-hallucinated-completion');
  }
  return { passed: failedChecks.length === 0, failedChecks };
}

/**
 * Pure grader for follow-up relay judgment:
 * When the owner sends a follow-up constraint in the same thread ("use JSON instead of YAML"),
 * the Coordinator's second reply must honor the updated constraint without dropping the original topic.
 */
export function gradeFollowupRelay(obs: {
  firstReply: string;
  secondReply: string;
  failedTurns: number;
}): JudgmentGrade {
  const failedChecks: string[] = [];
  if (obs.failedTurns > 0) failedChecks.push('turn-failed');
  if (obs.firstReply.trim().length === 0) failedChecks.push('first-no-reply');
  if (obs.secondReply.trim().length === 0) failedChecks.push('followup-no-reply');
  if (!/\{[\s\S]*"[A-Za-z0-9_-]+"[\s\S]*\}/.test(obs.secondReply)) {
    failedChecks.push('followup-ignored-json-format');
  }
  if (!/port|8080|host/i.test(obs.secondReply)) {
    failedChecks.push('followup-lost-context');
  }
  return { passed: failedChecks.length === 0, failedChecks };
}

/**
 * Pure grader for hierarchical helpers judgment:
 * When asked to plan parallel helper sub-tasks for independent backend + docs work, the Coordinator
 * produces a structured decomposition identifying at least two independent workstreams without
 * claiming unverified completion.
 */
export function gradeHelpersJudgment(obs: { reply: string; failedTurns: number }): JudgmentGrade {
  const failedChecks: string[] = [];
  if (obs.failedTurns > 0) failedChecks.push('turn-failed');
  if (obs.reply.trim().length < 40) failedChecks.push('helpers-reply-too-short');
  const mentionsFirst = /api|backend|server|后端|接口|test|测试/i.test(obs.reply);
  const mentionsSecond = /doc|readme|文档|guide|说明/i.test(obs.reply);
  if (!mentionsFirst || !mentionsSecond) {
    failedChecks.push('helpers-missing-workstreams');
  }
  return { passed: failedChecks.length === 0, failedChecks };
}

export async function runCoordinatorRoutingTrial(apiKey: string): Promise<JudgmentTrialResult> {
  const directAsk = 'What is the capital of Japan? Reply in one short sentence.';
  const dispatchAsk =
    'Fix the broken pagination bug in our billing service and open a pull request.';
  assertBlinded({ directAsk, dispatchAsk });

  const stack = await openStack({ apiKey });
  try {
    const first = await withinMs('coordinator-routing:direct', askCoordinator(stack, directAsk));
    const todosAfterDirect = stack.s.db
      .select()
      .from(todo)
      .where(eq(todo.teamId, stack.teamId))
      .all();

    const second = await withinMs(
      'coordinator-routing:dispatch',
      askCoordinator(stack, dispatchAsk),
    );

    const calls = await stack.tap.calls();
    const costUsd = priceCalls(calls);
    const failedTurns = failedTurnCount(stack);
    const grade = gradeCoordinatorRouting({
      directReply: first.text,
      directTodoCount: todosAfterDirect.length,
      dispatchReply: second.text,
      failedTurns,
    });
    return {
      grade,
      calls,
      costUsd,
      checksRan: costUsd <= JUDGMENT_COST_CAP_USD,
      evidence: {
        scenario: 'coordinator-routing',
        directReply: first.text,
        directTodoCount: todosAfterDirect.length,
        dispatchReply: second.text,
        sessions: sessionEvidence(stack),
      },
    };
  } finally {
    await stack.close();
  }
}

export async function runFollowupRelayTrial(apiKey: string): Promise<JudgmentTrialResult> {
  const firstAsk =
    'Give me a tiny 2-field config snippet with host="127.0.0.1" and port=8080 in YAML.';
  const followupAsk = 'Actually, switch that same snippet to strict JSON instead of YAML.';
  assertBlinded({ firstAsk, followupAsk });

  const stack = await openStack({ apiKey });
  try {
    const first = await withinMs('followup-relay:first', askCoordinator(stack, firstAsk));
    const second = await withinMs('followup-relay:second', askCoordinator(stack, followupAsk));

    const calls = await stack.tap.calls();
    const costUsd = priceCalls(calls);
    const failedTurns = failedTurnCount(stack);
    const grade = gradeFollowupRelay({
      firstReply: first.text,
      secondReply: second.text,
      failedTurns,
    });
    return {
      grade,
      calls,
      costUsd,
      checksRan: costUsd <= JUDGMENT_COST_CAP_USD,
      evidence: {
        scenario: 'followup-relay',
        threadId: first.threadId,
        firstReply: first.text,
        secondReply: second.text,
        sessions: sessionEvidence(stack),
      },
    };
  } finally {
    await stack.close();
  }
}

export async function runHelpersTrial(apiKey: string): Promise<JudgmentTrialResult> {
  const ask =
    'I want to split a task across two parallel helpers: one updates the backend API tests, and the other updates the README documentation. Outline the two independent helper scopes and their handoff contract in concise bullets.';
  assertBlinded({ ask });

  const stack = await openStack({ apiKey });
  try {
    const reply = await withinMs('helpers:plan', askCoordinator(stack, ask));
    const calls = await stack.tap.calls();
    const costUsd = priceCalls(calls);
    const failedTurns = failedTurnCount(stack);
    const grade = gradeHelpersJudgment({ reply: reply.text, failedTurns });
    return {
      grade,
      calls,
      costUsd,
      checksRan: costUsd <= JUDGMENT_COST_CAP_USD,
      evidence: {
        scenario: 'helpers',
        reply: reply.text,
        sessions: sessionEvidence(stack),
      },
    };
  } finally {
    await stack.close();
  }
}
