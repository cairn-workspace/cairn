import {
  isMergeApprovalQuestionAnswer,
  latestGitReceipt,
  type QuestionAnswerCardLike,
  resolveDefaultBranch,
} from '@cairn/shared';
import { and, eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { project, session, todo } from '../../db/schema.js';
import {
  approveProtectedPullRequest,
  maybeApproveProtectedSessionPullRequest,
  type OwnerApprovalActor,
} from '../../integrations/pr-protected-approval.js';
import { findMatchingGithubPrUrl } from '../../lib/github-pr-url.js';
import { renderApprovedPrMergeWorkflowSteps } from '../../prompts/ship.js';
import { githubRepoOfProject } from '../../state/projects/git.js';
import { oarQuestionAnswerText } from '../oar/oar-control-plane-hooks.js';
import type { OarStreamStore } from '../oar/oar-stream-store.js';

function projectOfSession(
  db: Db,
  sessionRow: { id: string; teamId: string; projectId?: string | null },
) {
  const projectId =
    sessionRow.projectId ??
    db
      .select({ projectId: todo.projectId })
      .from(todo)
      .where(and(eq(todo.latestBuildId, sessionRow.id), eq(todo.teamId, sessionRow.teamId)))
      .get()?.projectId ??
    null;
  if (!projectId) return null;
  return (
    db
      .select()
      .from(project)
      .where(and(eq(project.id, projectId), eq(project.teamId, sessionRow.teamId)))
      .get() ?? null
  );
}

export function formatWorkerQuestionAnswerPrompt(
  db: Db,
  sessionRow: { id: string; teamId: string; projectId?: string | null },
  content: QuestionAnswerCardLike,
): string {
  const baseText = oarQuestionAnswerText(content);
  if (!isMergeApprovalQuestionAnswer(content)) return baseText;
  const projectRow = projectOfSession(db, sessionRow);
  const linkedTodo = db
    .select({ hasChanges: todo.hasChanges })
    .from(todo)
    .where(and(eq(todo.latestBuildId, sessionRow.id), eq(todo.teamId, sessionRow.teamId)))
    .get();
  const sessRow = db
    .select({ ship: session.ship })
    .from(session)
    .where(eq(session.id, sessionRow.id))
    .get();
  if (!projectRow || (linkedTodo?.hasChanges !== true && !sessRow?.ship?.prUrl)) {
    return baseText;
  }
  const baseBranch = resolveDefaultBranch(projectRow.baseBranch);
  const sections: string[] = [baseText];
  const customShip = projectRow.shipInstruction?.trim();
  if (customShip) {
    sections.push(`Project merge instructions:\n${customShip}`);
  }
  if (projectRow.repoKind === 'github') {
    sections.push(renderApprovedPrMergeWorkflowSteps(baseBranch));
  }
  return sections.join('\n\n');
}

export async function maybeAutoApproveMergeQuestionPr(
  deps: {
    readonly db: Db;
    readonly store?: Pick<OarStreamStore, 'readAll'>;
    readonly githubAppTokenSocket?: string | null | undefined;
    readonly logger?: { warn?: (obj: object, msg?: string) => void } | undefined;
  },
  sessionRow: { id: string; teamId: string; projectId?: string | null },
  content: QuestionAnswerCardLike,
  actor: OwnerApprovalActor,
): Promise<void> {
  if (actor.sentByAgent === true || !isMergeApprovalQuestionAnswer(content)) return;
  const sessRow = deps.db
    .select({ ship: session.ship })
    .from(session)
    .where(eq(session.id, sessionRow.id))
    .get();
  if (sessRow?.ship?.prUrl && sessRow.ship.headSha) {
    await maybeApproveProtectedSessionPullRequest(
      {
        db: deps.db,
        githubAppTokenSocket: deps.githubAppTokenSocket,
        logger: deps.logger,
      },
      {
        sessionId: sessionRow.id,
        expectedHeadSha: sessRow.ship.headSha,
        actor,
      },
    );
    return;
  }
  if (!deps.store) return;
  const projectRow = projectOfSession(deps.db, sessionRow);
  const repoRef = projectRow ? githubRepoOfProject(projectRow) : null;
  if (!repoRef) return;
  const records = deps.store.readAll(sessionRow.id);
  const receipt = latestGitReceipt(records);
  if (!receipt?.headSha) return;
  const assistantText = [...records]
    .reverse()
    .filter((rec) => rec.kind === 'assistant')
    .slice(0, 10)
    .map((rec) => {
      const p = rec.payload as { text?: unknown } | null;
      return typeof p?.text === 'string' ? p.text : '';
    })
    .join('\n');
  const match = findMatchingGithubPrUrl(assistantText, repoRef);
  if (!match) return;
  await approveProtectedPullRequest(
    {
      githubAppTokenSocket: deps.githubAppTokenSocket,
      logger: deps.logger,
    },
    {
      owner: match.owner,
      repo: match.repo,
      prNumber: match.prNumber,
      expectedHeadSha: receipt.headSha,
      actor,
    },
  );
}
