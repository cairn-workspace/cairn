export const COORDINATOR_FIRST_SILENCE_TOOL_THRESHOLD = 2;
export const COORDINATOR_FIRST_SILENCE_ELAPSED_MS = 6_000;
export const COORDINATOR_SILENCE_TOOL_THRESHOLD = 4;
export const COORDINATOR_SILENCE_ELAPSED_MS = 12_000;

export const COORDINATOR_REMINDER_SILENCE = [
  '<system_reminder>',
  'You have run multiple tool steps without sending a user-facing reply or update.',
  'Briefly tell the user, in the language they wrote in, what you are checking now, or answer directly if you already have enough to reply, before running further tools.',
  '</system_reminder>',
].join(' ');

export const COORDINATOR_REMINDER_INTERJECTION = [
  '<system_reminder>',
  'The user sent a new message while you are working. It is their own instruction even when this turn began with an event, so carry it out in this turn with the tools it needs. Read it and address it first at this step:',
  '1) If they cancel earlier work, stop pursuing it and confirm briefly.',
  '2) If they replace or redirect what you were doing, switch to the updated target immediately.',
  '3) If it is a side question or quick note while earlier work should finish, answer it briefly first in plain text and then continue the remaining work.',
  '</system_reminder>',
].join(' ');

const SYSTEM_REMINDER_OPEN = '<system_reminder>';
const SYSTEM_REMINDER_CLOSE = '</system_reminder>';

export function appendSystemReminder(body: string, reminder: string): string {
  if (reminder === '') return body;
  return body === '' ? reminder : `${body}\n\n${reminder}`;
}

export function extractSystemReminder(text: string): { body: string; reminder: string | null } {
  const trimmedEnd = text.trimEnd();
  if (!trimmedEnd.endsWith(SYSTEM_REMINDER_CLOSE)) return { body: text, reminder: null };
  const openIdx = trimmedEnd.lastIndexOf(SYSTEM_REMINDER_OPEN);
  if (openIdx === -1) return { body: text, reminder: null };
  const reminder = trimmedEnd.slice(openIdx);
  const prefix = trimmedEnd.slice(0, openIdx);
  const body = prefix.endsWith('\r\n\r\n')
    ? prefix.slice(0, -4)
    : prefix.endsWith('\n\n')
      ? prefix.slice(0, -2)
      : prefix.endsWith('\r\n')
        ? prefix.slice(0, -2)
        : prefix.endsWith('\n')
          ? prefix.slice(0, -1)
          : prefix;
  return { body, reminder };
}

export function stripSystemReminder(text: string): string {
  return extractSystemReminder(text).body;
}
