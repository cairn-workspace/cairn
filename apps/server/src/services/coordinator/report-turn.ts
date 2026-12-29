import {
  ACTION_PROPOSAL_CARD_MARKER,
  COMPUTER_DIRECT_TOOLS,
  COMPUTER_OBSERVE_TOOLS,
  CONNECTOR_TOOL_PREFIX,
  MEMORY_TOOLS,
} from '@cairn/shared';
import { eq } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { actionProposal, coordinatorInput } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { safeParseJsonObject } from '../../lib/safe-json.js';
import { memoryEditIdOfPrompt } from '../memory/memory-edit-turns.js';
import { turnProvenance } from '../oar/turn-provenance.js';

const MAIL_TURN_OPEN_TOOLS: ReadonlySet<string> = new Set([
  'inspect_task',
  'list_tasks',
  'search_history',
  'find_thread',
  'read_thread',
  'memory_search',
  ...COMPUTER_OBSERVE_TOOLS,
  ...COMPUTER_DIRECT_TOOLS.filter((name) => name !== 'shell'),
]);
const ACTION_WAKE_PROVENANCE_PREFIX = ACTION_PROPOSAL_CARD_MARKER;

function mailTurnAllows(name: string, params: Record<string, unknown>): boolean {
  if (name === 'browser_act' && Array.isArray(params.actions)) {
    const usesSecret = params.actions.some(
      (item) =>
        item !== null &&
        typeof item === 'object' &&
        (item as Record<string, unknown>).kind === 'submit_secret',
    );
    if (usesSecret) return false;
  }
  return MAIL_TURN_OPEN_TOOLS.has(name) || name.startsWith(CONNECTOR_TOOL_PREFIX);
}

function proposalFromUntrustedTurn(db: Db, proposalId: string): boolean {
  const row = db
    .select({ inputJson: actionProposal.inputJson })
    .from(actionProposal)
    .where(eq(actionProposal.id, proposalId))
    .get();
  if (row === undefined) return false;
  const parsed = safeParseJsonObject(row.inputJson);
  if (parsed === null) return true;
  return parsed.untrustedTurn === true;
}

export function turnForcesOutboundApproval(db: Db, prompt: string | null): boolean {
  const provenance = turnProvenance(prompt);
  if (provenance === null) return false;
  if (provenance.startsWith('mail:')) return true;
  return (
    provenance.startsWith(ACTION_WAKE_PROVENANCE_PREFIX) &&
    proposalFromUntrustedTurn(db, provenance.slice(ACTION_WAKE_PROVENANCE_PREFIX.length))
  );
}

export type RestrictedTurnKind = 'mail' | 'memory-edit';

export function restrictedTurnKind(db: Db, prompt: string | null): RestrictedTurnKind | null {
  if (turnForcesOutboundApproval(db, prompt)) return 'mail';
  if (memoryEditIdOfPrompt(prompt) !== null) return 'memory-edit';
  return null;
}

export function isRestrictedCoordinatorStep(db: Db, stepId: string): boolean {
  const row = db
    .select({ content: coordinatorInput.content })
    .from(coordinatorInput)
    .where(eq(coordinatorInput.id, stepId))
    .get();
  return row !== undefined && restrictedTurnKind(db, row.content) !== null;
}

export function refuseRestrictedTurnTool(
  db: Db,
  prompt: string | null,
  name: string,
  params: Record<string, unknown> = {},
): void {
  const kind = restrictedTurnKind(db, prompt);
  if (kind === null) return;
  if (kind === 'mail') {
    if (mailTurnAllows(name, params)) return;
    throw new HttpError(403, `mail turn cannot call ${name}`);
  }
  if (kind === 'memory-edit') {
    if ((MEMORY_TOOLS as readonly string[]).includes(name)) return;
    throw new HttpError(403, `memory-edit turn cannot call ${name}`);
  }
}
