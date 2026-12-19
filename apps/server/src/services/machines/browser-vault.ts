import { createHash } from 'node:crypto';
import {
  type AskUserQuestion,
  approvalOptions,
  type BrowserSecretGrantItem,
  COMPUTER_BROWSER_TOOLS,
  isDaemonReadSecretName,
  type Locale,
  type MachineBrowserSecretsResponse,
  type SecretBox,
  uiText,
} from '@cairn/shared';
import { and, desc, eq, inArray, isNull, sql } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../../db/client.js';
import {
  actionJournal,
  actionProposal,
  computerCall,
  coordinatorInput,
  machine,
  secret,
} from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { newRecordId, nowMs } from '../../lib/ids.js';
import { proposalCardId, proposeAction } from '../actions/action-proposals.js';
import { announceQuestion } from '../coordinator/coordinator-questions.js';
import { isPersonDecider } from '../coordinator/person-decider.js';
import { machineRowDisplayName } from './machine-display.js';

export interface ComputerThread {
  teamId: string;
  userId: string;
  id: string;
}

function browserScopeFor(thread: ComputerThread): string {
  return `browser:${thread.userId}`;
}

import { turnForcesOutboundApproval } from '../coordinator/report-turn.js';
import { localeOfTeam } from '../system/user-locale.js';
import type { MachineDeps } from './machine-deps.js';

export const BROWSER_SECRET_AUTHORIZE_ACTION = 'browser.secret.authorize';
const BROWSER_SECRET_ALLOW_ONCE_WINDOW_MS = 10 * 60_000;
const CALL_REDACTION_TTL_MS = 10 * 60_000;

export const browserSecretBindingSchema = z.strictObject({
  teamId: z.string().min(1),
  secretId: z.string().min(1),
  secretName: z.string().min(1),
  policyRevision: z.number().int().positive(),
  origin: z.string().min(1),
  machineId: z.string().min(1),
});
export type BrowserSecretBinding = z.infer<typeof browserSecretBindingSchema>;

export interface PlannedBrowserSecretGrant {
  secretId: string;
  secretName: string;
  policyRevision: number;
  approvedOrigin: string;
  allowOnceProposalId?: string;
}

interface PendingDispatchSecretGrant {
  callId: string;
  machineId: string;
  teamId: string;
  stepId: string;
  items: readonly PlannedBrowserSecretGrant[];
  expiresAt: number;
}

const dispatchSecretGrants = new Map<string, PendingDispatchSecretGrant>();
const callRedactionValues = new Map<string, { values: string[]; expiresAt: number }>();

function pruneMaps(now: number): void {
  for (const [id, grant] of dispatchSecretGrants) {
    if (grant.expiresAt <= now) dispatchSecretGrants.delete(id);
  }
  for (const [id, entry] of callRedactionValues) {
    if (entry.expiresAt <= now) callRedactionValues.delete(id);
  }
}

export function dropBrowserSecretGrants(): void {
  dispatchSecretGrants.clear();
  callRedactionValues.clear();
}

function isLoopbackHost(hostname: string): boolean {
  const bare = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return bare === '127.0.0.1' || bare === 'localhost' || bare === '::1';
}

export function normalizeBrowserSecretOrigin(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (trimmed === '' || !URL.canParse(trimmed)) return null;
  const url = new URL(trimmed);
  if (url.username !== '' || url.password !== '') return null;
  if (url.protocol === 'https:') return url.origin;
  if (url.protocol === 'http:' && isLoopbackHost(url.hostname)) return url.origin;
  return null;
}

function trailingUrlOfBrowserResult(text: string | null): string | null {
  if (text === null || text === '') return null;
  const last = text.trimEnd().split('\n').at(-1)?.trim() ?? '';
  return /^https?:\/\/\S+$/i.test(last) ? last : null;
}

export function lastBrowserOriginForThread(
  db: Pick<Db, 'select'>,
  thread: ComputerThread,
): string | null {
  const rows = db
    .select({
      resultText: computerCall.resultText,
      stepId: computerCall.stepId,
    })
    .from(computerCall)
    .where(
      and(
        eq(computerCall.teamId, thread.teamId),
        eq(computerCall.state, 'done'),
        inArray(computerCall.tool, [...COMPUTER_BROWSER_TOOLS]),
      ),
    )
    .orderBy(desc(sql`"computer_call"."rowid"`))
    .limit(50)
    .all();
  const wanted = browserScopeFor(thread);
  for (const row of rows) {
    const input = db
      .select({ threadId: coordinatorInput.threadId })
      .from(coordinatorInput)
      .where(and(eq(coordinatorInput.stepId, row.stepId), eq(coordinatorInput.kind, 'initial')))
      .orderBy(desc(coordinatorInput.createdAt), desc(coordinatorInput.id))
      .limit(1)
      .get();
    if (input === undefined || browserScopeFor({ ...thread, id: input.threadId }) !== wanted)
      continue;
    const origin = normalizeBrowserSecretOrigin(trailingUrlOfBrowserResult(row.resultText));
    if (origin !== null) return origin;
  }
  return null;
}

export function browserSecretActionItems(
  tool: string,
  params: Record<string, unknown>,
): { ref: string; secret: string; origin?: string }[] {
  if (tool !== 'browser_act') return [];
  const rawActions = Array.isArray(params.actions) ? params.actions : [];
  const items: { ref: string; secret: string; origin?: string }[] = [];
  for (const rawItem of rawActions) {
    if (rawItem === null || typeof rawItem !== 'object' || Array.isArray(rawItem)) continue;
    const item = rawItem as Record<string, unknown>;
    if (item.kind !== 'submit_secret') continue;
    if (item.text !== undefined || item.value !== undefined) {
      throw new HttpError(400, 'submit_secret takes a secret name, never plaintext text or value');
    }
    const ref = typeof item.ref === 'string' ? item.ref.trim() : '';
    const secretName = typeof item.secret === 'string' ? item.secret.trim() : '';
    if (!/^@?e\d+$/.test(ref)) {
      throw new HttpError(400, 'submit_secret requires a snapshot @ref');
    }
    if (secretName === '') {
      throw new HttpError(400, 'submit_secret requires secret');
    }
    const origin = typeof item.origin === 'string' ? item.origin.trim() : undefined;
    items.push({ ref, secret: secretName, ...(origin !== undefined ? { origin } : {}) });
  }
  return items;
}

type SecretRow = typeof secret.$inferSelect;

function resolveEligibleBrowserSecret(
  db: Db,
  teamId: string,
  scopeProjectId: string | null,
  secretName: string,
  origin: string,
): SecretRow {
  const rows = db
    .select()
    .from(secret)
    .where(and(eq(secret.teamId, teamId), eq(secret.name, secretName)))
    .all();
  const projectMatch =
    scopeProjectId === null ? undefined : rows.find((row) => row.projectId === scopeProjectId);
  const teamMatch = rows.find((row) => row.projectId === null);
  const row = projectMatch ?? teamMatch;
  if (row === undefined || row.valueCipher === null) {
    throw new HttpError(404, `secret ${secretName} not found`);
  }
  if (row.usernameCipher !== null || isDaemonReadSecretName(row.name)) {
    throw new HttpError(403, `secret ${secretName} cannot be filled into browser forms`);
  }
  if (row.delivery === 'http' && row.httpOrigin !== origin) {
    throw new HttpError(
      403,
      `secret ${secretName} is restricted to origin ${row.httpOrigin ?? 'unknown'}`,
    );
  }
  return row;
}

export function browserSecretGrantTargetId(
  teamId: string,
  secretId: string,
  policyRevision: number,
  origin: string,
  machineId: string,
): string {
  return createHash('sha256')
    .update(JSON.stringify({ teamId, secretId, policyRevision, origin, machineId }))
    .digest('hex');
}

export function browserSecretApprovalCard(
  secretName: string,
  origin: string,
  machineName: string,
  locale: Locale = 'zh',
): AskUserQuestion[] {
  return [
    {
      header: uiText(locale, 'card.header.websiteApproval'),
      question: uiText(locale, 'card.websiteSecret.question', {
        origin,
        name: secretName,
        machine: machineName,
      }),
      options: approvalOptions(locale, ['approve', 'always', 'refuse']),
    },
  ];
}

export function parseBrowserSecretBinding(raw: unknown): BrowserSecretBinding {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new HttpError(400, 'invalid browser secret binding');
  }
  const { cardDigest: _card, untrustedTurn: _untrusted, ...rest } = raw as Record<string, unknown>;
  const parsed = browserSecretBindingSchema.safeParse(rest);
  if (!parsed.success) throw new HttpError(400, 'invalid browser secret binding');
  return parsed.data;
}

export function validateBrowserSecretApproval(
  db: Pick<Db, 'select'>,
  teamId: string,
  rawInput: unknown,
): BrowserSecretBinding {
  const binding = parseBrowserSecretBinding(rawInput);
  if (binding.teamId !== teamId) throw new HttpError(403, 'browser secret team mismatch');
  const origin = normalizeBrowserSecretOrigin(binding.origin);
  if (origin === null || origin !== binding.origin) {
    throw new HttpError(400, 'invalid browser secret origin');
  }
  const row = db
    .select()
    .from(secret)
    .where(and(eq(secret.id, binding.secretId), eq(secret.teamId, teamId)))
    .get();
  if (
    row === undefined ||
    row.name !== binding.secretName ||
    row.policyRevision !== binding.policyRevision ||
    row.valueCipher === null
  ) {
    throw new HttpError(409, `secret ${binding.secretName} changed or no longer exists`);
  }
  if (row.delivery === 'http' && row.httpOrigin !== origin) {
    throw new HttpError(403, `secret ${binding.secretName} is restricted to ${row.httpOrigin}`);
  }
  const host = db
    .select({ id: machine.id, retiredAt: machine.retiredAt })
    .from(machine)
    .where(and(eq(machine.id, binding.machineId), eq(machine.teamId, teamId)))
    .get();
  if (host === undefined || host.retiredAt !== null) {
    throw new HttpError(409, 'the target computer is no longer enrolled');
  }
  return binding;
}

export function browserSecretWakePrompt(
  outcome: string,
  binding: BrowserSecretBinding | null,
  proposalId: string,
): string {
  const name = binding?.secretName ?? 'the secret';
  const origin = binding?.origin ?? 'the website';
  if (outcome === 'executed') {
    return `The owner approved filling secret ${name} on ${origin} (proposal ${proposalId}). Retry browser_act with submit_secret now; you never see the secret value.`;
  }
  if (outcome === 'refused') {
    return `The owner declined filling secret ${name} on ${origin}. Do not fill it or ask again unless the owner asks you to.`;
  }
  return `The approval request to fill secret ${name} on ${origin} (${outcome}) did not complete; nothing was filled.`;
}

function allowOnceConsumed(db: Pick<Db, 'select'>, teamId: string, proposalId: string): boolean {
  return (
    db
      .select({ id: actionJournal.id })
      .from(actionJournal)
      .where(
        and(
          eq(actionJournal.teamId, teamId),
          eq(actionJournal.actionId, BROWSER_SECRET_AUTHORIZE_ACTION),
          eq(actionJournal.targetId, proposalId),
        ),
      )
      .get() !== undefined
  );
}

function activeGrantProposal(
  db: Pick<Db, 'select'>,
  binding: BrowserSecretBinding,
  now: number,
): typeof actionProposal.$inferSelect | null {
  const targetId = browserSecretGrantTargetId(
    binding.teamId,
    binding.secretId,
    binding.policyRevision,
    binding.origin,
    binding.machineId,
  );
  const candidates = db
    .select()
    .from(actionProposal)
    .where(
      and(
        eq(actionProposal.teamId, binding.teamId),
        eq(actionProposal.actionId, BROWSER_SECRET_AUTHORIZE_ACTION),
        eq(actionProposal.targetId, targetId),
        eq(actionProposal.status, 'executed'),
        isNull(actionProposal.revokedAt),
      ),
    )
    .all()
    .sort((a, b) => (b.decidedAt ?? b.createdAt) - (a.decidedAt ?? a.createdAt));

  for (const row of candidates) {
    if (row.decidedBy === null || !isPersonDecider(db, row.decidedBy, binding.teamId)) continue;
    try {
      const stored = parseBrowserSecretBinding(JSON.parse(row.inputJson));
      if (
        stored.secretId !== binding.secretId ||
        stored.secretName !== binding.secretName ||
        stored.policyRevision !== binding.policyRevision ||
        stored.origin !== binding.origin ||
        stored.machineId !== binding.machineId
      ) {
        continue;
      }
    } catch {
      continue;
    }
    if (row.decision === 'always') return row;
    if (
      row.decision === 'allow-once' &&
      row.decidedAt !== null &&
      now - row.decidedAt <= BROWSER_SECRET_ALLOW_ONCE_WINDOW_MS &&
      !allowOnceConsumed(db, binding.teamId, row.id)
    ) {
      return row;
    }
  }
  return null;
}

export type BrowserSecretDispatchCheck =
  | { kind: 'none' }
  | { kind: 'pending'; text: string }
  | {
      kind: 'ready';
      grants: readonly PlannedBrowserSecretGrant[];
    };

export function prepareBrowserSecretDispatch(
  deps: Pick<MachineDeps, 'db' | 'hub' | 'convHub'>,
  input: {
    thread: ComputerThread;
    /** Coordinator turn fields passed by the caller. */
    stepRow: { prompt: string | null; scopeProjectId: string | null };
    machineId: string;
    tool: string;
    params: Record<string, unknown>;
    now?: number;
  },
): BrowserSecretDispatchCheck {
  const actions = browserSecretActionItems(input.tool, input.params);
  if (actions.length === 0) return { kind: 'none' };
  if (turnForcesOutboundApproval(deps.db, input.stepRow.prompt)) {
    throw new HttpError(403, 'submit_secret is blocked on untrusted turns');
  }
  const now = input.now ?? nowMs();
  const threadOrigin = lastBrowserOriginForThread(deps.db, input.thread);
  const host = deps.db
    .select({ id: machine.id, name: machine.name, capabilities: machine.capabilities })
    .from(machine)
    .where(eq(machine.id, input.machineId))
    .get();
  const machineName = host === undefined ? input.machineId : machineRowDisplayName(host);
  const locale = localeOfTeam(deps.db);
  const grants: PlannedBrowserSecretGrant[] = [];

  for (const item of actions) {
    const requestedOrigin =
      item.origin !== undefined ? normalizeBrowserSecretOrigin(item.origin) : null;
    if (item.origin !== undefined && requestedOrigin === null) {
      throw new HttpError(
        400,
        'submit_secret origin must be an https:// origin or loopback http:// origin',
      );
    }
    if (requestedOrigin !== null && threadOrigin !== null && requestedOrigin !== threadOrigin) {
      throw new HttpError(
        403,
        `submit_secret origin ${requestedOrigin} does not match current browser page origin ${threadOrigin}`,
      );
    }
    const origin = requestedOrigin ?? threadOrigin;
    if (origin === null) {
      throw new HttpError(
        400,
        'submit_secret requires an open https or loopback browser page or explicit origin',
      );
    }
    const secretRow = resolveEligibleBrowserSecret(
      deps.db,
      input.thread.teamId,
      input.stepRow.scopeProjectId,
      item.secret,
      origin,
    );
    const binding: BrowserSecretBinding = {
      teamId: input.thread.teamId,
      secretId: secretRow.id,
      secretName: secretRow.name,
      policyRevision: secretRow.policyRevision,
      origin,
      machineId: input.machineId,
    };
    const approved = activeGrantProposal(deps.db, binding, now);
    if (approved === null) {
      const targetId = browserSecretGrantTargetId(
        binding.teamId,
        binding.secretId,
        binding.policyRevision,
        binding.origin,
        binding.machineId,
      );
      const proposal = proposeAction(deps.db, {
        teamId: binding.teamId,
        actionId: BROWSER_SECRET_AUTHORIZE_ACTION,
        targetId,
        input: binding,
        threadId: input.thread.id,
        scopeProjectId: input.stepRow.scopeProjectId,
        locale,
        card: browserSecretApprovalCard(binding.secretName, binding.origin, machineName, locale),
      });
      if (proposal.created) {
        announceQuestion(deps, input.thread.id, proposalCardId(proposal.proposalId));
      }
      return {
        kind: 'pending',
        text: `Waiting for owner approval (proposal ${proposal.proposalId}) to fill secret ${binding.secretName} on ${binding.origin}. Nothing was filled yet. Tell the owner this step needs their approval on the card and end your turn.`,
      };
    }
    grants.push({
      secretId: secretRow.id,
      secretName: secretRow.name,
      policyRevision: secretRow.policyRevision,
      approvedOrigin: origin,
      ...(approved.decision === 'allow-once' ? { allowOnceProposalId: approved.id } : {}),
    });
  }
  return { kind: 'ready', grants };
}

export function commitBrowserSecretDispatch(
  db: Db,
  input: {
    callId: string;
    machineId: string;
    teamId: string;
    stepId: string;
    grants: readonly PlannedBrowserSecretGrant[];
    expiresAt: number;
    now?: number;
  },
): void {
  if (input.grants.length === 0) return;
  const now = input.now ?? nowMs();
  pruneMaps(now);
  const allowOnceIds = [
    ...new Set(
      input.grants.map((g) => g.allowOnceProposalId).filter((id): id is string => id !== undefined),
    ),
  ];
  if (allowOnceIds.length > 0) {
    db.transaction(
      (tx) => {
        for (const proposalId of allowOnceIds) {
          if (allowOnceConsumed(tx, input.teamId, proposalId)) {
            throw new HttpError(409, 'one-time browser secret approval was already used');
          }
          tx.insert(actionJournal)
            .values({
              id: newRecordId(),
              teamId: input.teamId,
              actionId: BROWSER_SECRET_AUTHORIZE_ACTION,
              targetId: proposalId,
              inputHash: createHash('sha256').update(input.callId).digest('hex'),
              actor: 'coordinator',
              surface: 'coordinator',
              kind: 'run',
              createdAt: now,
            })
            .run();
        }
      },
      { behavior: 'immediate' },
    );
  }
  dispatchSecretGrants.set(input.callId, {
    callId: input.callId,
    machineId: input.machineId,
    teamId: input.teamId,
    stepId: input.stepId,
    items: input.grants,
    expiresAt: input.expiresAt,
  });
}

export function revokeDispatchBrowserSecretGrant(callId: string): void {
  dispatchSecretGrants.delete(callId);
}

export function redeemBrowserSecretGrant(
  deps: { db: Db; box: SecretBox },
  machineId: string,
  callId: string,
  now = nowMs(),
): MachineBrowserSecretsResponse {
  pruneMaps(now);
  const row = deps.db.select().from(computerCall).where(eq(computerCall.id, callId)).get();
  if (!row || row.machineId !== machineId || row.tool !== 'browser_act') {
    throw new HttpError(404, 'computer call not found');
  }
  if (row.state !== 'dispatched' && row.state !== 'running') {
    throw new HttpError(409, `computer call already ${row.state}`);
  }
  if (row.deadlineAt <= now) {
    throw new HttpError(409, 'computer call deadline expired');
  }
  const grant = dispatchSecretGrants.get(callId);
  if (
    grant === undefined ||
    grant.machineId !== machineId ||
    grant.teamId !== row.teamId ||
    grant.stepId !== row.stepId ||
    grant.expiresAt <= now
  ) {
    dispatchSecretGrants.delete(callId);
    throw new HttpError(409, 'browser secret grant unavailable or already redeemed');
  }
  dispatchSecretGrants.delete(callId);

  const secrets: BrowserSecretGrantItem[] = [];
  for (const item of grant.items) {
    const secretRow = deps.db
      .select()
      .from(secret)
      .where(and(eq(secret.id, item.secretId), eq(secret.teamId, grant.teamId)))
      .get();
    if (
      secretRow === undefined ||
      secretRow.valueCipher === null ||
      secretRow.policyRevision !== item.policyRevision
    ) {
      throw new HttpError(409, `secret ${item.secretName} changed before delivery`);
    }
    const value = deps.box.open(secretRow.valueCipher);
    secrets.push({
      secretName: item.secretName,
      approvedOrigin: item.approvedOrigin,
      value,
    });
  }
  callRedactionValues.set(callId, {
    values: secrets.map((s) => s.value),
    expiresAt: now + CALL_REDACTION_TTL_MS,
  });
  return { secrets };
}

export function browserSecretsForRedaction(callId: string, now = nowMs()): readonly string[] {
  const entry = callRedactionValues.get(callId);
  if (entry === undefined) return [];
  if (entry.expiresAt <= now) {
    callRedactionValues.delete(callId);
    return [];
  }
  return entry.values;
}

export function clearBrowserSecretRedaction(callId: string): void {
  callRedactionValues.delete(callId);
}
