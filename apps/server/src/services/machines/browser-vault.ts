import { createHash } from 'node:crypto';
import {
  type BrowserSecretGrantItem,
  isDaemonReadSecretName,
  type MachineBrowserSecretsResponse,
  type SecretBox,
} from '@cairn/shared';
import { isLoopbackHost } from '@cairn/shared/loopback';
import { and, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../../db/client.js';
import { actionJournal, actionProposal, computerCall, machine, secret } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { nowMs } from '../../lib/ids.js';
import { isPersonDecider } from '../coordinator/person-decider.js';

interface ComputerThread {
  teamId: string;
  userId: string;
  id: string;
}

function _browserScopeFor(thread: ComputerThread): string {
  return `browser:${thread.userId}`;
}

export const BROWSER_SECRET_AUTHORIZE_ACTION = 'browser.secret.authorize';
const BROWSER_SECRET_ALLOW_ONCE_WINDOW_MS = 10 * 60_000;
const CALL_REDACTION_TTL_MS = 10 * 60_000;

const browserSecretBindingSchema = z.strictObject({
  teamId: z.string().min(1),
  secretId: z.string().min(1),
  secretName: z.string().min(1),
  policyRevision: z.number().int().positive(),
  origin: z.string().min(1),
  machineId: z.string().min(1),
});
type BrowserSecretBinding = z.infer<typeof browserSecretBindingSchema>;

interface PlannedBrowserSecretGrant {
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

function _trailingUrlOfBrowserResult(text: string | null): string | null {
  if (text === null || text === '') return null;
  const last = text.trimEnd().split('\n').at(-1)?.trim() ?? '';
  return /^https?:\/\/\S+$/i.test(last) ? last : null;
}

type SecretRow = typeof secret.$inferSelect;

function _resolveEligibleBrowserSecret(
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

function browserSecretGrantTargetId(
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

function _activeGrantProposal(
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
