import { formatAttachmentToken, redactSecrets } from '@cairn/shared';
import { and, asc, eq, inArray, sql } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { attachment, chiefMessage } from '../../db/schema.js';
import { isThreadAuthorizedAttachment } from './coordinator-attachment-tool.js';

const FILES_PER_ANSWER = 8;

type FileRow = Pick<typeof attachment.$inferSelect, 'id' | 'fileName' | 'storageKey' | 'createdBy'>;

/** The line in which a wake names the files a Worker made since the last one. */
export function formatWakeFile(label: string, attachmentId: string): string {
  return `${label} [attachmentId=${attachmentId}]`;
}

function wakeFileIds(prompt: string): string[] {
  return [...prompt.matchAll(/\[attachmentId=([^\]\s]+)\]/g)].map((match) => match[1] ?? '');
}

/** A file stands in the conversation once a message or a question card carries it. */
function shownInThread(db: Db, threadId: string, file: FileRow): boolean {
  return (
    db
      .select({ id: chiefMessage.id })
      .from(chiefMessage)
      .where(
        and(
          eq(chiefMessage.threadId, threadId),
          sql`(instr(${chiefMessage.content}, ${file.storageKey}) > 0 or instr(${chiefMessage.content}, ${file.id}) > 0)`,
        ),
      )
      .limit(1)
      .get() !== undefined
  );
}

/**
 * The Coordinator's answer with the files it is about: those it named, and on a wake those the
 * wake tells of. The conversation shows a file once, and of two with one name the later one.
 */
export function withAnswerFiles(
  db: Db,
  input: {
    readonly teamId: string;
    readonly threadId: string;
    readonly text: string;
    readonly named: readonly string[];
    readonly wakePrompt: string | null;
  },
): string {
  const { teamId, threadId, text, wakePrompt } = input;
  const ids = new Set([...input.named, ...(wakePrompt === null ? [] : wakeFileIds(wakePrompt))]);
  if (ids.size === 0) return text;
  const latest = new Map<string, FileRow>();
  for (const file of db
    .select({
      id: attachment.id,
      fileName: attachment.fileName,
      storageKey: attachment.storageKey,
      createdBy: attachment.createdBy,
    })
    .from(attachment)
    .where(
      and(
        eq(attachment.teamId, teamId),
        eq(attachment.status, 'ready'),
        inArray(attachment.id, [...ids]),
      ),
    )
    .orderBy(asc(attachment.createdAt), asc(sql`rowid`))
    .all()) {
    if (!isThreadAuthorizedAttachment({ db, teamId, sessionId: '' }, threadId, file.id)) continue;
    latest.set(`${file.createdBy} ${file.fileName}`, file);
  }
  const tokens = [...latest.values()]
    .filter((file) => !text.includes(file.storageKey) && !text.includes(file.id))
    .filter((file) => wakePrompt === null || !shownInThread(db, threadId, file))
    .slice(-FILES_PER_ANSWER)
    .map((file) =>
      formatAttachmentToken(
        String(redactSecrets(file.fileName).value)
          .replace(/\[REDACTED\]/g, 'REDACTED')
          .replace(/[[\]\r\n]/g, ' '),
        file.storageKey,
      ),
    );
  return tokens.length === 0 ? text : `${text}\n\n${tokens.join('\n')}`;
}
