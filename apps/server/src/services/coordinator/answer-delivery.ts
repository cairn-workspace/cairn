import type { AskUserAnswer, TaskDecision } from '@cairn/shared';
import type { Db } from '../../db/client.js';
import { nowMs } from '../../lib/ids.js';
import {
  type StoreDeps,
  updateWorkerQuestion,
  type WorkerQuestionRow,
  workerQuestionRows,
} from '../oar/worker-question-store.js';

function rowOf(db: Db, buildId: string, requestId: string): WorkerQuestionRow | null {
  return workerQuestionRows(db, buildId).find((row) => row.id === requestId) ?? null;
}

export function recordAnswer(
  deps: StoreDeps,
  buildId: string,
  requestId: string,
  answer: { text: string; by: TaskDecision['by'] },
): boolean {
  const row = rowOf(deps.db, buildId, requestId);
  if (row === null || row.content.status === 'answered') return false;
  const answers: AskUserAnswer[] = row.content.questions.map((question) => ({
    header: question.header,
    text: answer.text,
  }));
  const { cancelReason: _cancelled, cancelKind: _cancelKind, ...rest } = row.content;
  updateWorkerQuestion(
    deps,
    buildId,
    requestId,
    {
      ...rest,
      status: 'answered',
      answers,
      answeredAt: nowMs(),
      answeredBy: answer.by,
      deliveredAt: null,
    },
    row.createdAt,
  );
  return true;
}
