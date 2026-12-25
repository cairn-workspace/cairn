import type { HostToolDefinition } from '@cairn/oar-runtime';
import {
  automationFilterSchema,
  PR_SUBSCRIPTION_EVENTS,
  PR_SUBSCRIPTION_MAX_DEBOUNCE_MS,
  PR_SUBSCRIPTION_MAX_WAKES,
  type PrSubscriptionEvent,
  prSubscriptionEventSchema,
  TOOL_NAMES,
} from '@cairn/shared';
import {
  COORDINATOR_SEND_LATER_PREFIX,
  cancelWatchUrl,
  createWatchUrl,
  scheduleSendLater,
  subscribeToPrMerge,
  WATCH_URL_MAX_TIMEOUT_SECONDS,
  WATCH_URL_MIN_TIMEOUT_SECONDS,
} from '../schedules/wake-tools.js';
import { TeamStreamHub } from '../system/events.js';
import {
  type CoordinatorMcpDeps,
  num,
  resolveCoordinatorUser,
  str,
} from './oar-coordinator-mcp-validation.js';

export function coordinatorWakeTools(deps: CoordinatorMcpDeps): readonly HostToolDefinition[] {
  const scheduleDeps = () => ({ db: deps.db, hub: deps.hub ?? new TeamStreamHub() });
  const targetFor = (args: Readonly<Record<string, unknown>>) => {
    const todoId = str(args, 'todoId');
    const threadId = str(args, 'targetThreadId') ?? deps.threadId ?? deps.sessionId;
    if (todoId !== undefined) return { todoId };
    return { chiefThreadId: threadId };
  };
  return [
    {
      name: TOOL_NAMES.sendLater,
      alwaysLoad: false,
      description:
        'Schedule a one-shot Automation that wakes this Coordinator thread (or a specified targetThreadId/todoId) once at a future time with the provided note, then disables itself.',
      inputSchema: {
        type: 'object',
        properties: {
          runAt: {
            type: ['number', 'string'],
            description: 'Future epoch millisecond timestamp or ISO 8601 timestamp.',
          },
          delaySeconds: {
            type: 'number',
            minimum: 1,
            description: 'Alternative to runAt: delay in seconds from now.',
          },
          note: {
            type: 'string',
            minLength: 1,
            description: 'Reminder text delivered when the one-shot wake fires.',
          },
          targetThreadId: { type: 'string' },
          todoId: { type: 'string' },
        },
        required: ['note'],
        additionalProperties: false,
      },
      invoke: async (args) => {
        const rawRunAt = args.runAt;
        const runAt =
          typeof rawRunAt === 'number' || typeof rawRunAt === 'string' ? rawRunAt : undefined;
        const delaySeconds = num(args, 'delaySeconds');
        return scheduleSendLater(scheduleDeps(), {
          teamId: deps.teamId,
          createdBy: `${COORDINATOR_SEND_LATER_PREFIX}${deps.threadId ?? deps.sessionId}`,
          note: str(args, 'note') ?? '',
          ...(runAt !== undefined ? { runAt } : {}),
          ...(delaySeconds !== undefined ? { delaySeconds } : {}),
          ...targetFor(args),
        });
      },
    },
    {
      name: TOOL_NAMES.subscribePr,
      alwaysLoad: false,
      description:
        'Subscribe this Coordinator thread (or a specified targetThreadId/todoId) to a GitHub pull_request merged webhook event via Cairn event triggers and disable automatically after firing once.',
      inputSchema: {
        type: 'object',
        properties: {
          prNumber: { type: 'integer', minimum: 1 },
          repo: {
            type: 'string',
            description: 'Optional GitHub repository full name (owner/repo).',
          },
          note: {
            type: 'string',
            description: 'Optional follow-up prompt delivered when a subscribed PR event fires.',
          },
          events: {
            type: 'array',
            items: { type: 'string', enum: [...PR_SUBSCRIPTION_EVENTS] },
            minItems: 1,
            maxItems: 4,
            description:
              'PR events to wait for: merged, comment, review, check_failed (defaults to ["merged"]).',
          },
          headSha: { type: 'string', minLength: 7, maxLength: 64 },
          allowedAuthors: { type: 'array', items: { type: 'string' }, maxItems: 50 },
          selfAuthors: { type: 'array', items: { type: 'string' }, maxItems: 20 },
          maxWakes: { type: 'integer', minimum: 1, maximum: PR_SUBSCRIPTION_MAX_WAKES },
          debounceMs: { type: 'integer', minimum: 0, maximum: PR_SUBSCRIPTION_MAX_DEBOUNCE_MS },
          targetThreadId: { type: 'string' },
          todoId: { type: 'string' },
        },
        required: ['prNumber'],
        additionalProperties: false,
      },
      invoke: async (args) => {
        const prNumber = num(args, 'prNumber') ?? Number.NaN;
        const repo = str(args, 'repo');
        const note = str(args, 'note');
        const headSha = str(args, 'headSha');
        const maxWakes = num(args, 'maxWakes');
        const debounceMs = num(args, 'debounceMs');
        const rawEvents = Array.isArray(args.events) ? args.events : undefined;
        const events = rawEvents
          ?.map((e) => prSubscriptionEventSchema.safeParse(e))
          .filter((r): r is { success: true; data: PrSubscriptionEvent } => r.success)
          .map((r) => r.data);
        const allowedAuthors = Array.isArray(args.allowedAuthors)
          ? args.allowedAuthors.filter((v): v is string => typeof v === 'string')
          : undefined;
        const selfAuthors = Array.isArray(args.selfAuthors)
          ? args.selfAuthors.filter((v): v is string => typeof v === 'string')
          : undefined;
        return subscribeToPrMerge(scheduleDeps(), {
          teamId: deps.teamId,
          createdBy: `coordinator:${deps.threadId ?? deps.sessionId}`,
          prNumber,
          ...(repo !== undefined ? { repo } : {}),
          ...(note !== undefined ? { note } : {}),
          ...(events !== undefined && events.length > 0 ? { events } : {}),
          ...(headSha !== undefined ? { headSha } : {}),
          ...(allowedAuthors !== undefined ? { allowedAuthors } : {}),
          ...(selfAuthors !== undefined ? { selfAuthors } : {}),
          ...(maxWakes !== undefined ? { maxWakes } : {}),
          ...(debounceMs !== undefined ? { debounceMs } : {}),
          ...targetFor(args),
        });
      },
    },
    {
      name: TOOL_NAMES.watchUrl,
      alwaysLoad: false,
      description:
        'Create a one-shot webhook inbox URL backed by Cairn webhook schedules. Returns the one-time webhookUrl and id; when an external service POSTs to it (or timeoutSeconds elapses), this Coordinator thread (or targetThreadId/todoId) wakes with the bounded payload wrapped as untrusted data and the watch disables itself.',
      inputSchema: {
        type: 'object',
        properties: {
          note: {
            type: 'string',
            description: 'Optional follow-up note delivered when the webhook fires or times out.',
          },
          timeoutSeconds: {
            type: 'number',
            minimum: WATCH_URL_MIN_TIMEOUT_SECONDS,
            maximum: WATCH_URL_MAX_TIMEOUT_SECONDS,
            description:
              'Optional timeout in seconds (60..604800). If no callback arrives, wakes with a timeout notice.',
          },
          filter: {
            type: 'object',
            description: 'Optional Cairn automation filter ({ all?: [...], any?: [...] }).',
          },
          targetThreadId: { type: 'string' },
          todoId: { type: 'string' },
        },
        required: [],
        additionalProperties: false,
      },
      invoke: async (args) => {
        const note = str(args, 'note');
        const timeoutSeconds = num(args, 'timeoutSeconds');
        const filter =
          args.filter !== undefined ? automationFilterSchema.parse(args.filter) : undefined;
        return createWatchUrl(scheduleDeps(), {
          teamId: deps.teamId,
          createdBy: `coordinator:${deps.threadId ?? deps.sessionId}`,
          ...(note !== undefined ? { note } : {}),
          ...(timeoutSeconds !== undefined ? { timeoutSeconds } : {}),
          ...(filter !== undefined ? { filter } : {}),
          ...targetFor(args),
        });
      },
    },
    {
      name: TOOL_NAMES.unwatchUrl,
      alwaysLoad: false,
      description:
        'Cancel an active watch_url webhook inbox by watchId so future POSTs are rejected with 401 and never wake.',
      inputSchema: {
        type: 'object',
        properties: {
          watchId: {
            type: 'string',
            minLength: 1,
            description: 'The id returned by watch_url.',
          },
          targetThreadId: { type: 'string' },
          todoId: { type: 'string' },
        },
        required: ['watchId'],
        additionalProperties: false,
      },
      invoke: async (args) => {
        const watchId = str(args, 'watchId') ?? '';
        const todoId = str(args, 'todoId');
        const targetThreadId = str(args, 'targetThreadId');
        return cancelWatchUrl(
          { ...scheduleDeps(), user: resolveCoordinatorUser(deps) },
          {
            teamId: deps.teamId,
            watchId,
            ...(todoId !== undefined ? { todoId } : {}),
            ...(todoId === undefined && targetThreadId !== undefined
              ? { chiefThreadId: targetThreadId }
              : {}),
          },
        );
      },
    },
  ];
}
