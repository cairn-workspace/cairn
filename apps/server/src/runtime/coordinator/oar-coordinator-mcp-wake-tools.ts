import type { HostToolDefinition } from '@cairn/oar-runtime';
import {
  automationFilterSchema,
  COORDINATOR_WATCH_TOOL_INPUT_SCHEMA,
  PR_SUBSCRIPTION_EVENTS,
  PR_SUBSCRIPTION_MAX_DEBOUNCE_MS,
  PR_SUBSCRIPTION_MAX_WAKES,
  prSubscriptionEventSchema,
  SCRIPT_PROBE_MAX_CONSECUTIVE_ERRORS,
  SCRIPT_PROBE_MAX_INTERVAL_SECONDS,
  SCRIPT_PROBE_MAX_PROBE_TIMEOUT_SECONDS,
  SCRIPT_PROBE_MAX_TIMEOUT_SECONDS,
  SCRIPT_PROBE_MIN_INTERVAL_SECONDS,
  SCRIPT_PROBE_MIN_PROBE_TIMEOUT_SECONDS,
  SCRIPT_PROBE_MIN_TIMEOUT_SECONDS,
  TOOL_NAMES,
} from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import { z } from 'zod';
import { machine, project, session, todo } from '../../db/schema.js';
import { HttpError } from '../../lib/errors.js';
import { createScriptWatch } from '../../state/schedules/script-watch.js';
import {
  COORDINATOR_SEND_LATER_PREFIX,
  cancelWatch,
  createWatchUrl,
  scheduleSendLater,
  subscribeToPrMerge,
  WATCH_URL_MAX_TIMEOUT_SECONDS,
  WATCH_URL_MIN_TIMEOUT_SECONDS,
} from '../../state/schedules/wake-tools.js';
import { TeamStreamHub } from '../../system/events.js';
import {
  type CoordinatorMcpDeps,
  resolveCoordinatorUser,
} from './oar-coordinator-mcp-validation.js';

const watchArgsSchema = z.union([
  z.object({
    action: z.literal('create'),
    kind: z.literal('timer'),
    note: z.string().trim().min(1).max(16_000),
    runAt: z.union([z.number().int().positive(), z.string().trim().min(1).max(128)]).optional(),
    delaySeconds: z.number().finite().positive().optional(),
    targetThreadId: z.string().trim().min(1).optional(),
    taskId: z.string().trim().min(1).optional(),
    requestId: z.string().trim().min(1).optional(),
  }),
  z.object({
    action: z.literal('create'),
    kind: z.literal('pr'),
    prNumber: z.number().int().positive(),
    repo: z.string().trim().min(1).max(256).optional(),
    note: z.string().trim().min(1).max(16_000).optional(),
    events: z.array(prSubscriptionEventSchema).min(1).max(PR_SUBSCRIPTION_EVENTS.length).optional(),
    headSha: z.string().trim().min(7).max(64).optional(),
    allowedAuthors: z.array(z.string().trim().min(1).max(100)).max(50).optional(),
    selfAuthors: z.array(z.string().trim().min(1).max(100)).max(20).optional(),
    maxWakes: z.number().int().min(1).max(PR_SUBSCRIPTION_MAX_WAKES).optional(),
    debounceMs: z.number().int().min(0).max(PR_SUBSCRIPTION_MAX_DEBOUNCE_MS).optional(),
    targetThreadId: z.string().trim().min(1).optional(),
    taskId: z.string().trim().min(1).optional(),
    requestId: z.string().trim().min(1).optional(),
  }),
  z.object({
    action: z.literal('create'),
    kind: z.literal('script'),
    command: z.string().trim().min(1).max(4_000),
    intervalSeconds: z
      .number()
      .int()
      .min(SCRIPT_PROBE_MIN_INTERVAL_SECONDS)
      .max(SCRIPT_PROBE_MAX_INTERVAL_SECONDS)
      .optional(),
    probeTimeoutSeconds: z
      .number()
      .int()
      .min(SCRIPT_PROBE_MIN_PROBE_TIMEOUT_SECONDS)
      .max(SCRIPT_PROBE_MAX_PROBE_TIMEOUT_SECONDS)
      .optional(),
    timeoutSeconds: z
      .number()
      .int()
      .min(SCRIPT_PROBE_MIN_TIMEOUT_SECONDS)
      .max(SCRIPT_PROBE_MAX_TIMEOUT_SECONDS)
      .optional(),
    expectStdoutRegex: z.string().min(1).max(200).optional(),
    maxConsecutiveErrors: z
      .number()
      .int()
      .min(1)
      .max(SCRIPT_PROBE_MAX_CONSECUTIVE_ERRORS)
      .optional(),
    note: z.string().trim().min(1).max(16_000).optional(),
    targetThreadId: z.string().trim().min(1).optional(),
    taskId: z.string().trim().min(1).optional(),
    requestId: z.string().trim().min(1).optional(),
  }),
  z.object({
    action: z.literal('create'),
    kind: z.literal('webhook'),
    note: z.string().trim().min(1).max(16_000).optional(),
    timeoutSeconds: z
      .number()
      .finite()
      .min(WATCH_URL_MIN_TIMEOUT_SECONDS)
      .max(WATCH_URL_MAX_TIMEOUT_SECONDS)
      .optional(),
    filter: automationFilterSchema.optional(),
    targetThreadId: z.string().trim().min(1).optional(),
    taskId: z.string().trim().min(1).optional(),
    requestId: z.string().trim().min(1).optional(),
  }),
  z.object({
    action: z.literal('cancel'),
    watchId: z.string().trim().min(1).max(256),
    targetThreadId: z.string().trim().min(1).optional(),
    taskId: z.string().trim().min(1).optional(),
    requestId: z.string().trim().min(1).optional(),
  }),
]);

function parseWatchArgs(args: Record<string, unknown>) {
  const parsed = watchArgsSchema.safeParse(args);
  if (!parsed.success) {
    throw new HttpError(400, parsed.error.issues[0]?.message ?? 'invalid watch arguments');
  }
  return parsed.data;
}

function resolveScriptWatchTarget(
  deps: CoordinatorMcpDeps,
  taskId?: string,
): { machineId: string; cwd?: string } {
  let projectId: string | null = deps.projectId ?? null;
  if (taskId !== undefined) {
    const todoRow = deps.db.select().from(todo).where(eq(todo.id, taskId)).get();
    if (todoRow?.teamId === deps.teamId) {
      projectId = todoRow.projectId ?? projectId;
      if (todoRow.latestBuildId !== null) {
        const worker = deps.db
          .select({ machineId: session.machineId })
          .from(session)
          .where(eq(session.id, todoRow.latestBuildId))
          .get();
        if (worker?.machineId != null && deps.machineHub.isConnected(worker.machineId)) {
          const proj =
            projectId !== null
              ? deps.db
                  .select({ localPath: project.localPath })
                  .from(project)
                  .where(eq(project.id, projectId))
                  .get()
              : undefined;
          const cwd = proj?.localPath?.trim();
          return cwd ? { machineId: worker.machineId, cwd } : { machineId: worker.machineId };
        }
      }
    }
  }
  let projectCwd: string | undefined;
  if (projectId !== null) {
    const proj = deps.db
      .select({ preferredMachineId: project.preferredMachineId, localPath: project.localPath })
      .from(project)
      .where(eq(project.id, projectId))
      .get();
    projectCwd = proj?.localPath?.trim() || undefined;
    if (proj?.preferredMachineId != null && deps.machineHub.isConnected(proj.preferredMachineId)) {
      return projectCwd
        ? { machineId: proj.preferredMachineId, cwd: projectCwd }
        : { machineId: proj.preferredMachineId };
    }
  }
  const connected = deps.db
    .select({ id: machine.id })
    .from(machine)
    .where(and(eq(machine.teamId, deps.teamId), isNull(machine.retiredAt)))
    .all()
    .filter((row) => deps.machineHub.isConnected(row.id));
  if (connected.length === 1 && connected[0] !== undefined) {
    return projectCwd
      ? { machineId: connected[0].id, cwd: projectCwd }
      : { machineId: connected[0].id };
  }
  throw new HttpError(409, 'no unique connected runner is available for script watch');
}

export function coordinatorWakeTools(deps: CoordinatorMcpDeps): HostToolDefinition[] {
  return [
    {
      name: TOOL_NAMES.watch,
      alwaysLoad: true,
      description:
        'Create or cancel a one-shot wake watch for a timer (delaySeconds/runAt), GitHub PR event (prNumber, including checks_passed/check_failed/merged/comment/review), inbound webhook callback URL, or bounded daemon-side script condition probe (kind="script", discarding noisy output until matched). Use action="create" with kind="timer"|"pr"|"webhook"|"script", or action="cancel" with watchId. For repeated timer checks, use exponential backoff (space checks further apart and stop + report after repeated unchanged checks). For open PRs, prefer kind="pr" instead of timer polling. If interval, target, timing, or alert criteria are underspecified, clarify via ask_user before creating.',
      inputSchema: COORDINATOR_WATCH_TOOL_INPUT_SCHEMA,
      invoke: async (args) => {
        const input = parseWatchArgs(args);
        const hub = deps.hub ?? new TeamStreamHub();
        const defaultThreadId = deps.threadId ?? deps.sessionId;
        if (input.action === 'cancel') {
          return cancelWatch(
            { db: deps.db, hub, user: resolveCoordinatorUser(deps), machineHub: deps.machineHub },
            {
              teamId: deps.teamId,
              watchId: input.watchId,
              ...(input.taskId !== undefined ? { todoId: input.taskId } : {}),
              chiefThreadId: input.targetThreadId ?? defaultThreadId,
            },
          );
        }
        const chiefThreadId =
          input.targetThreadId ?? (input.taskId === undefined ? defaultThreadId : undefined);
        const target = {
          ...(chiefThreadId !== undefined ? { chiefThreadId } : {}),
          ...(input.taskId !== undefined ? { todoId: input.taskId } : {}),
        };
        if (input.kind === 'timer') {
          return scheduleSendLater(
            { db: deps.db, hub },
            {
              teamId: deps.teamId,
              createdBy: `${COORDINATOR_SEND_LATER_PREFIX}${defaultThreadId}`,
              ...target,
              note: input.note,
              machineHub: deps.machineHub,
              ...(input.runAt !== undefined ? { runAt: input.runAt } : {}),
              ...(input.delaySeconds !== undefined ? { delaySeconds: input.delaySeconds } : {}),
            },
          );
        }
        if (input.kind === 'pr') {
          return subscribeToPrMerge(
            { db: deps.db, hub },
            {
              teamId: deps.teamId,
              createdBy: `coordinator:${defaultThreadId}`,
              ...target,
              prNumber: input.prNumber,
              machineHub: deps.machineHub,
              ...(input.repo !== undefined ? { repo: input.repo } : {}),
              ...(input.note !== undefined ? { note: input.note } : {}),
              ...(input.events !== undefined ? { events: input.events } : {}),
              ...(input.headSha !== undefined ? { headSha: input.headSha } : {}),
              ...(input.allowedAuthors !== undefined
                ? { allowedAuthors: input.allowedAuthors }
                : {}),
              ...(input.selfAuthors !== undefined ? { selfAuthors: input.selfAuthors } : {}),
              ...(input.maxWakes !== undefined ? { maxWakes: input.maxWakes } : {}),
              ...(input.debounceMs !== undefined ? { debounceMs: input.debounceMs } : {}),
            },
          );
        }
        if (input.kind === 'script') {
          const resolved = resolveScriptWatchTarget(deps, input.taskId);
          return createScriptWatch(
            { db: deps.db, hub, machineHub: deps.machineHub },
            {
              teamId: deps.teamId,
              createdBy: `coordinator:${defaultThreadId}`,
              machineId: resolved.machineId,
              ...target,
              command: input.command,
              ...(resolved.cwd !== undefined ? { cwd: resolved.cwd } : {}),
              ...(input.note !== undefined ? { note: input.note } : {}),
              ...(input.intervalSeconds !== undefined
                ? { intervalSeconds: input.intervalSeconds }
                : {}),
              ...(input.probeTimeoutSeconds !== undefined
                ? { probeTimeoutSeconds: input.probeTimeoutSeconds }
                : {}),
              ...(input.timeoutSeconds !== undefined
                ? { timeoutSeconds: input.timeoutSeconds }
                : {}),
              ...(input.expectStdoutRegex !== undefined
                ? { expectStdoutRegex: input.expectStdoutRegex }
                : {}),
              ...(input.maxConsecutiveErrors !== undefined
                ? { maxConsecutiveErrors: input.maxConsecutiveErrors }
                : {}),
            },
          );
        }
        return createWatchUrl(
          { db: deps.db, hub },
          {
            teamId: deps.teamId,
            createdBy: `coordinator:${defaultThreadId}`,
            ...target,
            machineHub: deps.machineHub,
            ...(input.note !== undefined ? { note: input.note } : {}),
            ...(input.timeoutSeconds !== undefined ? { timeoutSeconds: input.timeoutSeconds } : {}),
            ...(input.filter !== undefined ? { filter: input.filter } : {}),
          },
        );
      },
    },
  ];
}
