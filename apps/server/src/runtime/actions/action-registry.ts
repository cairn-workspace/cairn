import { createHash } from 'node:crypto';
import {
  type ActionEntry,
  type ActionSurface,
  type AskUserQuestion,
  approvalOptions,
  type ExternalActionClass,
  isConnectorActionId,
  isExternalActionClass,
  type Locale,
  type ProjectTargetInput,
  projectArchiveAction,
  projectDeleteAction,
  projectUnarchiveAction,
  SLICE1_ACTIONS,
  SSE_EVENT_TYPES,
  type TodoDeleteInput,
  todoDeleteAction,
  type UiKey,
  uiText,
} from '@cairn/shared';
import { and, desc, eq, inArray, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../../db/client.js';
import { actionJournal, actionProposal, project, session, todo } from '../../db/schema.js';
import { HttpError, notFound, parseWith } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { safeParseJson } from '../../lib/safe-json.js';
import {
  type MachineWakePort,
  stopProjectChiefTurns,
} from '../../services/coordinator/coordinator-turns.js';
import { dropHeldUpdatesForTodos } from '../../services/coordinator/holding-updates.js';
import { isPersonDecider } from '../../services/coordinator/person-decider.js';
import { removeChiefWatchesForProject } from '../../services/coordinator/watch-store.js';
import {
  type MeteredDispatchPlan,
  meteredDispatchPlanSchema,
  OAR_METERED_DISPATCH_ACTION,
} from '../../services/oar/oar-worker-dispatch.js';
import { isPersonalSpace } from '../../services/projects/project-scope.js';
import { deleteProject } from '../../services/projects/projects.js';
import { cancelQuotaWaitControl } from '../../services/providers/quota-classifier.js';
import type { ConversationStreamHub } from '../../services/system/events.js';
import { localeOfTeam } from '../../services/system/user-locale.js';
import {
  type ProjectWorkerMachineHub,
  stopProjectWorkerSessions,
} from '../../services/tasks/build-stop.js';
import { proposeAction, settlePendingProposal } from './proposal-store.js';

export interface ExecuteActionDeps {
  db: Db;
  reposDir: string;
  dataDir?: string;
  hub?: { publish(teamId: string, frame: () => object): void };
  machineHub?: MachineWakePort & ProjectWorkerMachineHub;
  convHub?: ConversationStreamHub;
  locale?: Locale;
}

export interface ExecuteActionRequest {
  id: string;
  input: unknown;
  actor: 'user' | 'coordinator';
  surface: ActionSurface;
  teamId: string;
  threadId?: string;
  scopeProjectId?: string | null;
  untrustedTurn?: boolean;
  subscribe?: boolean;
  registry?: readonly ActionEntry[];
}

export type ExecuteActionResult =
  | { status: 'executed'; journalId: string; output: unknown }
  | { status: 'pending'; proposalId: string; created: boolean };

const CARD_TITLE_MAX_CHARS = 80;
const CARD_PROJECT_MAX_CHARS = 40;
const CARD_TARGET_MAX_CHARS = 60;

function cardLocale(deps: ExecuteActionDeps): Locale {
  return deps.locale ?? localeOfTeam(deps.db);
}

const EXTERNAL_CLASS_KEYS: Record<ExternalActionClass, UiKey> = {
  send: 'card.external.send',
  submit: 'card.external.submit',
};

function cardText(raw: string, max: number): string {
  const plain = raw
    .normalize('NFKC')
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/[^\p{L}\p{M}\p{N}\s\-_.,:/@]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return plain.length > max ? `${plain.slice(0, max)}…` : plain;
}

interface BoundProposal {
  input: unknown;
  card?: AskUserQuestion[];
}

/**
 * Confirm-once spend gate for a worker that can only continue on a metered API
 * key. The plan names the provider, never the key; approval re-dispatches the
 * parked session and the key is opened from the provider row then.
 */
export const oarMeteredDispatchAction: ActionEntry<
  MeteredDispatchPlan,
  { sessionId: string; runEpoch: number }
> = {
  id: OAR_METERED_DISPATCH_ACTION,
  inputSchema: meteredDispatchPlanSchema,
  outputSchema: z
    .object({ sessionId: z.string().min(1), runEpoch: z.number().int().positive() })
    .strict(),
  scope: 'team',
  class: 'confirm-once',
  standingGrant: false,
  inverse: null,
  surfaces: ['app', 'coordinator'],
  targetOf: (input) => input.sessionId,
};

export function meteredDispatchCard(
  locale: Locale,
  provider: string,
  modelId: string,
): AskUserQuestion[] {
  return [
    {
      header: uiText(locale, 'card.header.approval'),
      question: uiText(locale, 'card.meteredKey.question', { provider, model: modelId }),
      options: approvalOptions(locale, ['approve', 'refuse']),
    },
  ];
}

function bindTodoDelete(
  db: Db,
  input: TodoDeleteInput,
  teamId: string,
  locale: Locale,
): BoundProposal {
  const rows = db
    .select({
      id: todo.id,
      v: todo.v,
      seqNum: todo.seqNum,
      title: todo.title,
      phase: todo.phase,
      projectName: project.name,
    })
    .from(todo)
    .leftJoin(project, eq(project.id, todo.projectId))
    .where(and(inArray(todo.id, input.todoIds), eq(todo.teamId, teamId)))
    .all();
  const missing = input.todoIds.find((id) => !rows.some((row) => row.id === id));
  if (missing !== undefined) throw notFound(`todo ${missing}`);
  const lines = rows
    .sort((a, b) => a.seqNum - b.seqNum)
    .map((row) =>
      uiText(locale, 'card.todoDelete.line', {
        title: cardText(row.title, CARD_TITLE_MAX_CHARS),
        project: cardText(row.projectName ?? '', CARD_PROJECT_MAX_CHARS),
        phase: row.phase,
      }),
    );
  return {
    input: {
      todoIds: input.todoIds,
      versions: Object.fromEntries(rows.map((row) => [row.id, row.v])),
    },
    card: [
      {
        header: uiText(locale, 'card.header.approval'),
        question: uiText(locale, 'card.todoDelete.question', {
          count: rows.length,
          items: lines.join(uiText(locale, 'card.todoDelete.separator')),
        }),
        options: approvalOptions(locale, ['approve', 'refuse']),
      },
    ],
  };
}

const CALL_FIELD_KEYS: Record<string, UiKey> = {
  to: 'card.field.to',
  recipient: 'card.field.to',
  recipient_email: 'card.field.to',
  recipients: 'card.field.to',
  cc: 'card.field.cc',
  bcc: 'card.field.bcc',
  subject: 'card.field.subject',
  title: 'card.field.title',
  body: 'card.field.body',
  text: 'card.field.text',
  message: 'card.field.text',
  content: 'card.field.text',
  url: 'card.field.url',
  command: 'card.field.command',
};
const CALL_FIELD_ORDER: readonly UiKey[] = [
  'card.field.to',
  'card.field.cc',
  'card.field.bcc',
  'card.field.subject',
  'card.field.title',
  'card.field.url',
  'card.field.command',
  'card.field.body',
  'card.field.text',
];
const CALL_RECIPIENT_KEY =
  /^(to|cc|bcc|email|emails|recipient|recipients|attendee|attendees)$|recipient|attendee|_emails?$|_list$|^to_/i;
const CALL_VALUE_MAX_CHARS = 4000;
const CALL_KEY_MAX_CHARS = 60;
const CALL_TOTAL_MAX_CHARS = 8000;

function tooLongToReview(what: string): HttpError {
  return new HttpError(
    400,
    `${what} is too long for the owner to review on one approval card, so nothing was parked or sent. Shorten the call or split it into smaller sends.`,
  );
}

function callValueText(value: unknown): string {
  const raw = typeof value === 'string' ? value : (JSON.stringify(value) ?? '');
  return raw
    .normalize('NFKC')
    .replace(/\r\n?/g, '\n')
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (ch) => (ch === '\n' ? ch : ' '))
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function callKeyText(key: string): string {
  const text = key
    .normalize('NFKC')
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (text.length > CALL_KEY_MAX_CHARS)
    throw tooLongToReview(`argument name "${text.slice(0, 20)}…"`);
  return text;
}

function indented(text: string): string {
  return text
    .split('\n')
    .map((line) => `  ${line}`)
    .join('\n');
}

function formatLabeledField(label: string, text: string, locale: Locale): string {
  return text.includes('\n') || text.length > 80
    ? `${uiText(locale, 'card.call.fieldBlock', { label })}\n${indented(text)}`
    : uiText(locale, 'card.call.fieldInline', { label, value: text });
}

function callFieldLines(key: string, value: unknown, locale: Locale): string {
  const text = callValueText(value);
  if (text.length > CALL_VALUE_MAX_CHARS) throw tooLongToReview(`argument "${callKeyText(key)}"`);
  const fieldKey = CALL_FIELD_KEYS[key];
  const label = fieldKey === undefined ? callKeyText(key) : uiText(locale, fieldKey);
  return formatLabeledField(label, text, locale);
}

function describeCall(input: unknown, locale: Locale): string {
  if (typeof input !== 'object' || input === null) return callFieldLines('content', input, locale);
  const rank = (key: string) => {
    const field = CALL_FIELD_KEYS[key];
    const at = field === undefined ? -1 : CALL_FIELD_ORDER.indexOf(field);
    if (CALL_RECIPIENT_KEY.test(key)) return at < 0 ? 0 : at;
    return at < 0 ? 100 : at + 10;
  };
  const sorted = Object.entries(input as Record<string, unknown>)
    .filter(([, value]) => value !== undefined && value !== null && value !== '')
    .map(([key, value], index) => ({ key, value, index }))
    .sort((a, b) => rank(a.key) - rank(b.key) || a.index - b.index);
  const sections: string[] = [];
  const extraParams: string[] = [];
  for (const field of sorted) {
    const fieldKey = CALL_FIELD_KEYS[field.key];
    if (fieldKey === undefined && !CALL_RECIPIENT_KEY.test(field.key)) {
      const text = callValueText(field.value);
      if (text.length > CALL_VALUE_MAX_CHARS) {
        throw tooLongToReview(`argument "${callKeyText(field.key)}"`);
      }
      extraParams.push(
        indented(
          uiText(locale, 'card.call.parameterEntry', { key: callKeyText(field.key), value: text }),
        ),
      );
      continue;
    }
    sections.push(callFieldLines(field.key, field.value, locale));
  }
  if (extraParams.length > 0) {
    sections.push(`${uiText(locale, 'card.call.parameters')}\n${extraParams.join('\n')}`);
  }
  const text = sections.join('\n');
  if (text.length > CALL_TOTAL_MAX_CHARS) throw tooLongToReview('the call');
  return text;
}

function outboundCallCard(entry: ActionEntry, input: unknown, locale: Locale): AskUserQuestion[] {
  const subject = entry.id.slice('connector.'.length).replace('.', ' · ');
  return [
    {
      header: uiText(locale, 'card.header.approval'),
      question: uiText(locale, 'card.outbound.question', {
        subject: cardText(subject, CARD_TARGET_MAX_CHARS),
        call: describeCall(input, locale),
      }),
      options: approvalOptions(locale, ['send', 'decline-send']),
    },
  ];
}

function externalCard(entry: ActionEntry, targetId: string, locale: Locale): AskUserQuestion[] {
  const key = isExternalActionClass(entry.class)
    ? EXTERNAL_CLASS_KEYS[entry.class]
    : EXTERNAL_CLASS_KEYS.send;
  const options = entry.standingGrant
    ? approvalOptions(locale, ['approve', 'always', 'refuse'])
    : approvalOptions(locale, ['approve', 'refuse']);
  return [
    {
      header: uiText(locale, 'card.header.approval'),
      question: uiText(locale, key, { target: cardText(targetId, CARD_TARGET_MAX_CHARS) }),
      options,
    },
  ];
}

function bindProjectDelete(
  db: Db,
  input: ProjectTargetInput,
  teamId: string,
  locale: Locale,
): BoundProposal {
  const row = requireOwnedProject(db, input.projectId, teamId);
  return {
    input,
    card: [
      {
        header: uiText(locale, 'card.header.approval'),
        question: uiText(locale, 'card.projectDelete.question', {
          name: cardText(row.name, CARD_PROJECT_MAX_CHARS),
        }),
        options: approvalOptions(locale, ['approve', 'refuse']),
      },
    ],
  };
}

function bindProposal(
  db: Db,
  entry: ActionEntry,
  input: unknown,
  teamId: string,
  locale: Locale,
): BoundProposal {
  if (entry.id === todoDeleteAction.id)
    return bindTodoDelete(db, input as TodoDeleteInput, teamId, locale);
  if (entry.id === projectDeleteAction.id) {
    return bindProjectDelete(db, input as ProjectTargetInput, teamId, locale);
  }
  const targetId = entry.targetOf(input);
  if (isExternalActionClass(entry.class)) {
    if (entry.scope === 'project') requireOwnedProject(db, targetId, teamId);
    if (isConnectorActionId(entry.id))
      return { input, card: outboundCallCard(entry, input, locale) };
    return { input, card: externalCard(entry, targetId, locale) };
  }
  requireOwnedProject(db, targetId, teamId);
  return { input };
}

type JournalTx = Parameters<Parameters<Db['transaction']>[0]>[0];

function inputHash(input: unknown): string {
  return createHash('sha256').update(JSON.stringify(input)).digest('hex');
}

function journalRow(
  request: ExecuteActionRequest,
  actionId: string,
  targetId: string,
  hash: string,
): typeof actionJournal.$inferInsert {
  return {
    id: newRecordId(),
    teamId: request.teamId,
    actionId,
    targetId,
    actor: request.actor,
    surface: request.surface,
    kind: 'run',
    inputHash: hash,
    createdAt: nowMs(),
  };
}

function requireOwnedProject(db: Pick<Db, 'select'>, projectId: string, teamId: string) {
  const row = db.select().from(project).where(eq(project.id, projectId)).get();
  if (row === undefined || row.teamId !== teamId || isPersonalSpace(row)) {
    throw notFound(`project ${projectId}`);
  }
  return row;
}

type ProposalRow = typeof actionProposal.$inferSelect;

function storedInputOf(row: ProposalRow): unknown {
  const parsed = safeParseJson(row.inputJson);
  if (!parsed.ok) return null;
  const stored = parsed.value;
  if (stored !== null && typeof stored === 'object' && !Array.isArray(stored)) {
    const { cardDigest: _, untrustedTurn: __, ...rest } = stored as Record<string, unknown>;
    return rest;
  }
  return stored;
}

function grantConsumed(
  db: Db,
  teamId: string,
  actionId: string,
  targetId: string,
  hash: string,
  since: number,
): boolean {
  return db
    .select({ createdAt: actionJournal.createdAt })
    .from(actionJournal)
    .where(
      and(
        eq(actionJournal.teamId, teamId),
        eq(actionJournal.actionId, actionId),
        eq(actionJournal.targetId, targetId),
        eq(actionJournal.inputHash, hash),
        eq(actionJournal.kind, 'run'),
        eq(actionJournal.actor, 'coordinator'),
      ),
    )
    .all()
    .some((run) => run.createdAt >= since);
}

function coveringGrant(
  db: Db,
  teamId: string,
  entry: ActionEntry,
  targetId: string,
  input: unknown,
): ProposalRow | undefined {
  const rows = db
    .select()
    .from(actionProposal)
    .where(
      and(
        eq(actionProposal.teamId, teamId),
        eq(actionProposal.actionId, entry.id),
        eq(actionProposal.targetId, targetId),
        eq(actionProposal.status, 'executed'),
      ),
    )
    .all()
    .filter((row) => row.decidedBy !== null && isPersonDecider(db, row.decidedBy, teamId));
  const standing = rows.find((row) => row.decision === 'always');
  if (standing !== undefined) return standing;
  const hash = inputHash(input);
  const approved = rows
    .filter((row) => row.decision === 'allow-once' && inputHash(storedInputOf(row)) === hash)
    .sort((a, b) => (b.decidedAt ?? b.createdAt) - (a.decidedAt ?? a.createdAt));
  return approved.find(
    (row) => !grantConsumed(db, teamId, entry.id, targetId, hash, row.decidedAt ?? row.createdAt),
  );
}

function archiveOn(
  tx: JournalTx,
  projectId: string,
  teamId: string,
  archived: boolean,
): { projectId: string; archivedAt: number | null } {
  const row = requireOwnedProject(tx, projectId, teamId);
  if ((row.archivedAt !== null) === archived) {
    return { projectId: row.id, archivedAt: row.archivedAt };
  }
  const archivedAt = archived ? nowMs() : null;
  tx.update(project).set({ archivedAt }).where(eq(project.id, row.id)).run();
  if (archivedAt !== null) {
    const sids = new Set<string>();
    for (const s of tx
      .select({ id: session.id })
      .from(session)
      .where(eq(session.projectId, row.id))
      .all())
      sids.add(s.id);
    const projectTodoIds: string[] = [];
    for (const t of tx
      .select({ id: todo.id, latestBuildId: todo.latestBuildId })
      .from(todo)
      .where(eq(todo.projectId, row.id))
      .all()) {
      projectTodoIds.push(t.id);
      if (t.latestBuildId !== null) sids.add(t.latestBuildId);
    }
    for (const sid of sids) cancelQuotaWaitControl(tx, sid, archivedAt);
    removeChiefWatchesForProject(tx, teamId, row.id);
    if (projectTodoIds.length > 0) dropHeldUpdatesForTodos(tx as unknown as Db, projectTodoIds);
  }
  return { projectId: row.id, archivedAt };
}

export function executeAction(
  deps: ExecuteActionDeps,
  request: ExecuteActionRequest,
): ExecuteActionResult {
  const registry: readonly ActionEntry[] = request.registry ?? SLICE1_ACTIONS;
  const entry = registry.find((item) => item.id === request.id);
  if (entry === undefined) throw new HttpError(400, `unknown action ${request.id}`);
  const input = parseWith(entry.inputSchema, request.input, 'input');
  if (entry.class === 'owner-only') throw new HttpError(403, `action ${entry.id} is owner-only`);
  if (!entry.surfaces.includes(request.surface)) {
    throw new HttpError(403, `action ${entry.id} is not on surface ${request.surface}`);
  }
  const targetId = entry.targetOf(input);
  const locale = cardLocale(deps);
  const asks = entry.class === 'confirm-once' || isExternalActionClass(entry.class);
  if (request.actor === 'coordinator' && asks) {
    const covered =
      isExternalActionClass(entry.class) &&
      ((entry.class === 'send' && request.untrustedTurn !== true) ||
        coveringGrant(deps.db, request.teamId, entry, targetId, input) !== undefined);
    if (!covered) {
      if (!request.threadId)
        throw new HttpError(400, 'coordinator confirm-once requires a threadId');
      const bound = bindProposal(deps.db, entry, input, request.teamId, locale);
      const proposed = proposeAction(deps.db, {
        teamId: request.teamId,
        actionId: entry.id,
        targetId,
        input: bound.input,
        threadId: request.threadId,
        scopeProjectId: request.scopeProjectId ?? null,
        locale,
        ...(request.untrustedTurn === true ? { untrusted: true } : {}),
        ...(request.subscribe !== undefined ? { subscribe: request.subscribe } : {}),
        ...(bound.card === undefined ? {} : { card: bound.card }),
      });
      return { status: 'pending', ...proposed };
    }
  }
  if (entry.id === todoDeleteAction.id) {
    throw new HttpError(403, `action ${entry.id} runs only through an approved proposal`);
  }
  if (entry.scope === 'project') requireOwnedProject(deps.db, targetId, request.teamId);
  const hash = inputHash(input);
  if (isExternalActionClass(entry.class)) {
    const row = journalRow(request, entry.id, targetId, hash);
    deps.db.transaction(
      (tx) => {
        tx.insert(actionJournal).values(row).run();
        settlePendingProposal(tx, request.teamId, entry.id, targetId, locale);
      },
      { behavior: 'immediate' },
    );
    return {
      status: 'executed',
      journalId: row.id,
      output: entry.outputSchema.parse({ authorized: true }),
    };
  }
  if (entry.id === projectDeleteAction.id) {
    const output = projectDeleteAction.outputSchema.parse({ projectId: targetId, deleted: true });
    const row = journalRow(request, entry.id, targetId, hash);
    const removed = deleteProject(deps, targetId, (tx, deleted) => {
      if (deleted.teamId !== request.teamId) throw notFound(`project ${targetId}`);
      tx.insert(actionJournal).values(row).run();
      settlePendingProposal(tx, request.teamId, entry.id, targetId, locale);
    });
    if (!removed) throw notFound(`project ${targetId}`);
    deps.hub?.publish(request.teamId, () => ({
      type: SSE_EVENT_TYPES.projectUpdated,
      projectId: targetId,
    }));
    return { status: 'executed', journalId: row.id, output };
  }
  const archived = entry.id === projectArchiveAction.id;
  if (entry.id !== projectArchiveAction.id && entry.id !== projectUnarchiveAction.id) {
    throw new HttpError(400, `unknown action ${entry.id}`);
  }
  const row = journalRow(request, entry.id, targetId, hash);
  const output = deps.db.transaction(
    (tx) => {
      const next = archiveOn(tx, targetId, request.teamId, archived);
      tx.insert(actionJournal).values(row).run();
      return entry.outputSchema.parse(next);
    },
    { behavior: 'immediate' },
  );
  if (archived) {
    stopProjectChiefTurns(
      { db: deps.db, machineHub: deps.machineHub, convHub: deps.convHub },
      request.teamId,
      targetId,
    );
    stopProjectWorkerSessions(
      { db: deps.db, hub: deps.hub, machineHub: deps.machineHub, convHub: deps.convHub },
      request.teamId,
      targetId,
    );
  }
  deps.hub?.publish(request.teamId, () => ({
    type: SSE_EVENT_TYPES.projectUpdated,
    projectId: targetId,
  }));
  return { status: 'executed', journalId: row.id, output };
}

export interface UndoJournalInput {
  journalId: string;
  teamId: string;
  actor: 'user' | 'coordinator';
  surface: ActionSurface;
  registry?: readonly ActionEntry[];
}

export function undoJournalEntry(
  deps: {
    db: Db;
    hub?: { publish(teamId: string, frame: () => object): void };
    machineHub?: MachineWakePort & ProjectWorkerMachineHub;
    convHub?: ConversationStreamHub;
  },
  input: UndoJournalInput,
): { journalId: string } {
  const registry: readonly ActionEntry[] = input.registry ?? SLICE1_ACTIONS;
  let conflictJournalId: string | undefined;
  let undoneProjectId: string | null = null;
  let undoneArchived = false;
  const undoRowId = deps.db.transaction(
    (tx) => {
      const found = tx
        .select({ rowid: sql<number>`rowid`, row: actionJournal })
        .from(actionJournal)
        .where(eq(actionJournal.id, input.journalId))
        .get();
      if (found === undefined || found.row.teamId !== input.teamId) {
        throw notFound(`journal ${input.journalId}`);
      }
      const row = found.row;
      if (row.kind !== 'run' && row.kind !== 'undo') {
        throw new HttpError(409, `journal ${row.id} is not undoable`, 'not-undoable');
      }
      const entry = registry.find((item) => item.id === row.actionId);
      const inverse =
        entry === undefined || entry.inverse === null
          ? undefined
          : registry.find((item) => item.id === entry.inverse);
      const archivePair =
        inverse?.id === projectArchiveAction.id || inverse?.id === projectUnarchiveAction.id;
      if (inverse === undefined || !archivePair) {
        throw new HttpError(409, `action ${row.actionId} has no inverse`, 'no-inverse');
      }
      const blocker = tx
        .select({ id: actionJournal.id })
        .from(actionJournal)
        .where(
          and(
            eq(actionJournal.teamId, row.teamId),
            eq(actionJournal.targetId, row.targetId),
            inArray(actionJournal.kind, ['run', 'undo']),
            sql`rowid > ${found.rowid}`,
          ),
        )
        .orderBy(desc(sql`rowid`))
        .get();
      if (blocker !== undefined) {
        conflictJournalId = blocker.id;
        tx.insert(actionJournal)
          .values({
            id: newRecordId(),
            teamId: row.teamId,
            actionId: row.actionId,
            targetId: row.targetId,
            actor: input.actor,
            surface: input.surface,
            kind: 'undo-refused',
            inputHash: inputHash({ undoOf: row.id }),
            createdAt: nowMs(),
          })
          .run();
        return null;
      }
      const inverseInput = parseWith(inverse.inputSchema, { projectId: row.targetId }, 'input');
      undoneArchived = inverse.id === projectArchiveAction.id;
      archiveOn(tx, row.targetId, row.teamId, undoneArchived);
      undoneProjectId = row.targetId;
      const undoId = newRecordId();
      tx.insert(actionJournal)
        .values({
          id: undoId,
          teamId: row.teamId,
          actionId: inverse.id,
          targetId: row.targetId,
          actor: input.actor,
          surface: input.surface,
          kind: 'undo',
          inputHash: inputHash(inverseInput),
          createdAt: nowMs(),
        })
        .run();
      return undoId;
    },
    { behavior: 'immediate' },
  );
  if (undoRowId === null) {
    throw new HttpError(
      409,
      `journal ${input.journalId} cannot be undone: the target changed in ${conflictJournalId}`,
      'undo-refused',
      { conflictJournalId },
    );
  }
  if (undoneProjectId !== null) {
    if (undoneArchived) {
      stopProjectChiefTurns(
        { db: deps.db, machineHub: deps.machineHub, convHub: deps.convHub },
        input.teamId,
        undoneProjectId,
      );
      stopProjectWorkerSessions(
        { db: deps.db, hub: deps.hub, machineHub: deps.machineHub, convHub: deps.convHub },
        input.teamId,
        undoneProjectId,
      );
    }
    deps.hub?.publish(input.teamId, () => ({
      type: SSE_EVENT_TYPES.projectUpdated,
      projectId: undoneProjectId,
    }));
  }
  return { journalId: undoRowId };
}
