import type { ComputerRelayResult } from '@cairn/shared';
import { and, desc, eq, like } from 'drizzle-orm';
import type { Db } from '../db/client.js';
import { attachment, chiefThread, computerCall } from '../db/schema.js';
import { HttpError } from '../lib/errors.js';
import { attachCoordinatorFile } from './agent-attachments.js';
import type { MachineDeps } from './machine-deps.js';
import { refuseRestrictedTurnTool } from './report-turn.js';

type CoordinatorStepRow = Parameters<typeof attachCoordinatorFile>[1] & {
  kind?: string;
  ownerMessageIds?: readonly string[] | null;
};

const HANDLE = /^img-([0-9a-f]{12})-([1-9])$/;
const EXT_BY_MIME: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
};

function handleOf(callId: string, index: number): string {
  return `img-${callId.slice(0, 12)}-${index + 1}`;
}

export function withImageHandles(
  db: Db,
  stepRow: CoordinatorStepRow,
  toolCallId: string | undefined,
  result: ComputerRelayResult,
): ComputerRelayResult {
  if (stepRow.kind !== 'chief' || toolCallId === undefined || !result.images?.length) return result;
  try {
    refuseRestrictedTurnTool(db, stepRow.prompt, 'attach_file', {});
  } catch {
    return result;
  }
  const row = db
    .select({ id: computerCall.id, resultImages: computerCall.resultImages })
    .from(computerCall)
    .where(and(eq(computerCall.stepId, stepRow.id), eq(computerCall.toolCallId, toolCallId)))
    .orderBy(desc(computerCall.createdAt), desc(computerCall.id))
    .all()
    .find((candidate) => (candidate.resultImages ?? []).length > 0);
  if (row === undefined) return result;
  const lines = (row.resultImages ?? []).map(
    (image, index) =>
      `[image ${handleOf(row.id, index)} (${image.mimeType}): the user does not see tool images; to show it in the chat, call attach_file {"image": "${handleOf(row.id, index)}"}]`,
  );
  return { ...result, text: `${result.text}\n${lines.join('\n')}` };
}

export function attachToolImage(
  deps: MachineDeps,
  stepRow: CoordinatorStepRow,
  params: Record<string, unknown>,
): ComputerRelayResult {
  const { db } = deps;
  const threadRow = db.select().from(chiefThread).where(eq(chiefThread.id, stepRow.buildId)).get();
  if (stepRow.kind !== 'chief' || threadRow === undefined)
    throw new HttpError(400, 'attach_file image works only in a Coordinator conversation');
  const caption = params.caption;
  if (caption !== undefined && (typeof caption !== 'string' || caption.length > 500))
    throw new HttpError(400, 'attach_file caption must be a string of at most 500 characters');
  if (params.path !== undefined)
    throw new HttpError(400, 'attach_file takes either path or image, not both');
  const handle = typeof params.image === 'string' ? params.image.trim() : '';
  const match = HANDLE.exec(handle);
  const notFound = {
    text: `attach_file: no image ${JSON.stringify(handle)} in this conversation. Pass an image id exactly as a tool result printed it ([image img-…]).`,
  };
  if (match === null) return notFound;
  const prefix = match[1] as string;
  const index = Number(match[2]) - 1;
  const image = db
    .select({ id: computerCall.id, resultImages: computerCall.resultImages })
    .from(computerCall)
    .where(
      and(
        like(computerCall.id, `${prefix}%`),
        eq(computerCall.teamId, threadRow.teamId),
        eq(computerCall.stepId, stepRow.id),
      ),
    )
    .all()
    .map((row) => row.resultImages?.[index])
    .find((candidate) => candidate !== undefined);
  const ext = image === undefined ? undefined : EXT_BY_MIME[image.mimeType];
  if (image === undefined || ext === undefined) return notFound;
  const fileName = `${handle}.${ext}`;
  const earlier = db
    .select({ id: attachment.id, storageKey: attachment.storageKey, sha256: attachment.sha256 })
    .from(attachment)
    .where(
      and(
        eq(attachment.teamId, threadRow.teamId),
        eq(attachment.createdBy, `step:${stepRow.id}`),
        eq(attachment.fileName, fileName),
      ),
    )
    .get();
  if (earlier !== undefined)
    return {
      text: JSON.stringify({
        id: earlier.id,
        key: earlier.storageKey,
        sha256: earlier.sha256,
        note: 'already in this reply',
      }),
    };
  const attached = attachCoordinatorFile(deps, stepRow, threadRow, {
    fileName,
    caption: typeof caption === 'string' && caption.trim() !== '' ? caption : 'Screenshot',
    bytes: Buffer.from(image.data, 'base64'),
  });
  return { text: JSON.stringify(attached) };
}
