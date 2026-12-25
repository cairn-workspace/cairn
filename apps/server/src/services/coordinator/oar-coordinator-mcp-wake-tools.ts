import type { HostToolDefinition } from '@cairn/oar-runtime';
import { TOOL_NAMES } from '@cairn/shared';
import {
  COORDINATOR_SEND_LATER_PREFIX,
  scheduleSendLater,
  subscribeToPrMerge,
} from '../schedules/wake-tools.js';
import { TeamStreamHub } from '../system/events.js';
import { type CoordinatorMcpDeps, num, str } from './oar-coordinator-mcp-validation.js';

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
            description: 'Optional follow-up prompt delivered when the PR merges.',
          },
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
        return subscribeToPrMerge(scheduleDeps(), {
          teamId: deps.teamId,
          createdBy: `coordinator:${deps.threadId ?? deps.sessionId}`,
          prNumber,
          ...(repo !== undefined ? { repo } : {}),
          ...(note !== undefined ? { note } : {}),
          ...targetFor(args),
        });
      },
    },
  ];
}
