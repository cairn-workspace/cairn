import {
  type AgentRole,
  assertRoleCapability,
  assertRoleTrustTier,
  createSharedNoActionNeededTool,
  getRoleProfile,
  type HostToolDefinition,
  parseTurnEvidence,
  roleAllowsTrustTier,
  roleHasCapability,
  TURN_EVIDENCE_SCHEMA,
} from '@cairn/oar-runtime';
import { extractRepliesTail, QUICK_REPLIES_MAX, QUICK_REPLY_MAX_CHARS } from '@cairn/shared';
import { HttpError } from '../../lib/errors.js';
import { cancelVoluntaryHoldingRewake, scheduleVoluntaryHoldingRewake } from './holding-updates.js';
import type { CoordinatorMcpDeps } from './oar-coordinator-mcp-validation.js';
import { type NoActionReason, recordTurnOutcome } from './turn-outcome.js';

export const COORDINATOR_COMMUNICATION_TOOL_NAMES = ['reply_to_owner', 'no_action_needed'] as const;

export interface TurnCommunicationContext {
  readonly turnId: string | null;
  readonly threadId: string | null;
}

export interface RecordCommunicationInput {
  readonly turnId: string;
  readonly threadId: string;
  readonly kind: 'reply' | 'no_action';
  readonly text?: string | undefined;
  readonly reason?: NoActionReason | undefined;
  readonly evidence?: readonly string[] | undefined;
  readonly dedupeKey?: string | undefined;
  readonly suggestedReplies?: readonly string[] | undefined;
  readonly droppedSuggestedRepliesCount?: number | undefined;
  readonly attachmentIds?: readonly string[] | undefined;
}

export interface CommunicationToolDeps {
  readonly resolveTurn: () => TurnCommunicationContext;
  readonly record: (input: RecordCommunicationInput) => unknown;
}

function badRequest(message: string): Error {
  return new HttpError(400, message);
}

function parseDedupeKey(raw: unknown): string | undefined {
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw badRequest('dedupeKey must be a non-empty string');
  }
  return raw.trim();
}

function parseSuggestedReplies(raw: unknown): readonly string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== 'string')) {
    throw badRequest('suggestedReplies must be an array of strings');
  }
  const cleaned = raw.map((item) => item.trim()).filter((item) => item !== '');
  return cleaned.length > 0 ? cleaned : undefined;
}

function parseAttachmentIds(raw: unknown): readonly string[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || raw.some((item) => typeof item !== 'string')) {
    throw badRequest('attachmentIds must be an array of strings');
  }
  const cleaned = [...new Set(raw.map((item) => item.trim()).filter((item) => item !== ''))].slice(
    0,
    8,
  );
  return cleaned.length > 0 ? cleaned : undefined;
}

export function createReplyToOwnerTool(
  deps: CommunicationToolDeps,
  options: { readonly audience?: string; readonly role?: AgentRole } = {},
): HostToolDefinition {
  const audience = options.audience ?? 'the owner';
  const role: AgentRole = options.role ?? 'coordinator';
  return {
    name: 'reply_to_owner',
    alwaysLoad: true,
    description:
      `Deliver your message to ${audience} explicitly through a tool and close this turn's reply. ` +
      'Use this for answers to questions, research summaries, and informational/status wake reports ' +
      '(pair any <mark>...</mark> decision sentence with matching `suggestedReplies` or a `<replies>` tail; when a wake prompt explicitly requests ask_user with mergeSessionId or targetSessionId, call ask_user instead). ' +
      'Pass authorized attachmentIds (from wake summaries `[attachmentId=...]`) when referencing Worker deliverables. ' +
      'For status answers and factual reports where no owner decision is required, write crisp declarative sentences without trailing offer questions (for example "需要我…吗？" or "Want me to ...?"). ' +
      'Call at most one closing tool per turn; do not also call no_action_needed. ' +
      'When sending a retryable alert, pass a stable dedupeKey so repeating the same event after a restart never delivers it twice.',
    inputSchema: {
      type: 'object',
      additionalProperties: false,
      required: ['text'],
      properties: {
        text: {
          type: 'string',
          minLength: 1,
          description: `The complete message to deliver to ${audience}, in ${audience}'s language.`,
        },
        dedupeKey: {
          type: 'string',
          minLength: 1,
          maxLength: 200,
          description:
            'Stable event identifier for this alert (for example taskId + revision). Replays with an already-delivered dedupeKey are ignored without a second delivery.',
        },
        suggestedReplies: {
          type: 'array',
          maxItems: QUICK_REPLIES_MAX,
          items: { type: 'string', minLength: 1, maxLength: QUICK_REPLY_MAX_CHARS },
          description: 'Optional concise next-step replies for the owner.',
        },
        attachmentIds: {
          type: 'array',
          maxItems: 8,
          items: { type: 'string', minLength: 1 },
          description:
            'Optional authorized attachment IDs (for example from wake summaries `[attachmentId=...]`) to attach directly to this reply.',
        },
        evidence: TURN_EVIDENCE_SCHEMA,
      },
    },
    invoke: (args) => {
      assertRoleCapability(role, 'ask_owner');
      assertRoleTrustTier(role, 'owner_interaction');
      const ctx = deps.resolveTurn();
      if (!ctx.turnId || !ctx.threadId) {
        throw badRequest('reply_to_owner requires an active turn context');
      }
      const extracted = extractRepliesTail(typeof args.text === 'string' ? args.text : '');
      const text = extracted.text.trim();
      if (text === '') {
        throw badRequest('reply_to_owner requires non-empty text');
      }
      const evidence = parseTurnEvidence(args.evidence, badRequest);
      const dedupeKey = parseDedupeKey(args.dedupeKey);
      const explicitReplies = parseSuggestedReplies(args.suggestedReplies);
      const attachmentIds = parseAttachmentIds(args.attachmentIds);
      const suggestedReplies =
        explicitReplies ??
        (extracted.suggestedReplies.length > 0 ? extracted.suggestedReplies : undefined);
      const droppedSuggestedRepliesCount =
        explicitReplies === undefined && extracted.droppedCount > 0
          ? extracted.droppedCount
          : undefined;
      return deps.record({
        turnId: ctx.turnId,
        threadId: ctx.threadId,
        kind: 'reply',
        text,
        ...(evidence !== undefined ? { evidence } : {}),
        ...(dedupeKey !== undefined ? { dedupeKey } : {}),
        ...(suggestedReplies !== undefined ? { suggestedReplies } : {}),
        ...(droppedSuggestedRepliesCount !== undefined ? { droppedSuggestedRepliesCount } : {}),
        ...(attachmentIds !== undefined ? { attachmentIds } : {}),
      });
    },
  };
}

export function createNoActionNeededTool(
  deps: CommunicationToolDeps,
  options: { readonly audience?: string } = {},
): HostToolDefinition {
  return createSharedNoActionNeededTool(
    {
      badRequest,
      record: ({ reason, evidence }) => {
        const ctx = deps.resolveTurn();
        if (!ctx.turnId || !ctx.threadId) {
          throw badRequest('no_action_needed requires an active turn context');
        }
        return deps.record({
          turnId: ctx.turnId,
          threadId: ctx.threadId,
          kind: 'no_action',
          reason,
          ...(evidence !== undefined ? { evidence } : {}),
        });
      },
    },
    options,
  );
}

export function buildCoordinatorCommunicationTools(
  mcpDeps: CoordinatorMcpDeps,
  role: AgentRole = 'coordinator',
): HostToolDefinition[] {
  const roleProfile = getRoleProfile(role);
  if (!roleProfile.supportsHostTools) {
    return [];
  }
  const commDeps: CommunicationToolDeps = {
    resolveTurn: () => ({
      turnId: mcpDeps.turnId?.() ?? null,
      threadId: mcpDeps.threadId ?? null,
    }),
    record: (input) => {
      const row = recordTurnOutcome({ db: mcpDeps.db, ...input });
      if (input.kind === 'no_action' && input.reason === 'holding_updates') {
        scheduleVoluntaryHoldingRewake(mcpDeps.db, {
          threadId: input.threadId,
          turnId: input.turnId,
          ...(input.evidence !== undefined ? { evidence: input.evidence } : {}),
        });
      } else if (input.kind === 'reply') {
        cancelVoluntaryHoldingRewake(mcpDeps.db, input.threadId);
      }
      return row;
    },
  };
  const tools: HostToolDefinition[] = [];
  if (roleHasCapability(role, 'ask_owner') && roleAllowsTrustTier(role, 'owner_interaction')) {
    tools.push(createReplyToOwnerTool(commDeps, { role }));
  }
  tools.push(createNoActionNeededTool(commDeps));
  return tools;
}
