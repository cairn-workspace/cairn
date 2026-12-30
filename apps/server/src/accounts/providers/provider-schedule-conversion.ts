import {
  type Locale,
  type ProviderScheduleRequest,
  providerScheduleRequestOf,
  providerScheduleToolKind,
  type StepKind,
  uiText,
  unwrapCairnToolCall,
} from '@cairn/shared';
import { and, eq, gte } from 'drizzle-orm';
import type { Db } from '../../db/client.js';
import { chiefMessage, chiefThread, schedule } from '../../db/schema.js';
import { nowMs } from '../../lib/ids.js';
import { type MachineDeps, upsertChiefRow } from '../../machines/machine-deps.js';
import { createSchedule, ownerTimeZone } from '../../state/schedules/schedules.js';
import { localeOfTeam } from '../../system/user-locale.js';

type StepRow = {
  id: string;
  buildId: string;
  kind: StepKind;
  claimedAt: number | null;
  createdAt: number;
  scopeProjectId: string | null;
};

const RUNTIME_LABEL: Record<string, string> = {
  'claude-code': 'Claude Code',
  pi: 'Pi',
  devin: 'Devin',
  antigravity: 'Antigravity',
};

function runtimeLabel(locale: Locale, runtime: string): string {
  return RUNTIME_LABEL[runtime] ?? uiText(locale, 'misc.provider.other');
}

interface ToolCallRow {
  name: string;
  arguments: unknown;
  isError: boolean;
}

function toolCallsSince(db: Db, stepRow: StepRow): ToolCallRow[] {
  const since = stepRow.claimedAt ?? stepRow.createdAt;
  const rows = db
    .select({ content: chiefMessage.content })
    .from(chiefMessage)
    .where(
      and(
        eq(chiefMessage.threadId, stepRow.buildId),
        eq(chiefMessage.role, 'assistant'),
        gte(chiefMessage.createdAt, since),
      ),
    )
    .all();
  const calls: ToolCallRow[] = [];
  for (const row of rows) {
    const content = row.content;
    if (typeof content !== 'object' || content === null) continue;
    const record = content as { kind?: unknown; call?: Record<string, unknown> };
    if (record.kind !== 'toolcall' || record.call === undefined) continue;
    const name = record.call.name;
    if (typeof name !== 'string') continue;
    calls.push({
      name,
      arguments: record.call.arguments,
      isError: record.call.isError === true,
    });
  }
  return calls;
}

function isCairnScheduleCreation(call: ToolCallRow): boolean {
  if (call.isError === true) return false;
  const unwrapped = unwrapCairnToolCall(call);
  return unwrapped.name === 'automations';
}

function noticeId(stepRow: StepRow, suffix: string): string {
  return `provider-schedule-${stepRow.id}-${suffix}`;
}

function say(deps: MachineDeps, stepRow: StepRow, suffix: string, text: string, now: number): void {
  upsertChiefRow(deps, {
    id: noticeId(stepRow, suffix),
    threadId: stepRow.buildId,
    projectId: stepRow.scopeProjectId ?? null,
    role: 'system',
    content: text,
    createdAt: now,
  });
}

function createConverted(
  deps: MachineDeps,
  stepRow: StepRow,
  request: ProviderScheduleRequest,
  teamId: string,
  tz: string,
): { nextRunAt: number | null } {
  const record = createSchedule(
    deps,
    request.kind === 'once'
      ? {
          teamId,
          chiefThreadId: stepRow.buildId,
          kind: 'once',
          at: request.at ?? nowMs(),
          prompt: request.prompt,
          tz,
          createdBy: 'coordinator',
        }
      : {
          teamId,
          chiefThreadId: stepRow.buildId,
          kind: 'cron',
          cron: request.cron ?? '',
          prompt: request.prompt,
          tz,
          createdBy: 'coordinator',
        },
  );
  return { nextRunAt: record.nextRunAt };
}

function coveredInThisTurn(
  deps: MachineDeps,
  stepRow: StepRow,
  request: ProviderScheduleRequest,
): boolean {
  const since = stepRow.claimedAt ?? stepRow.createdAt;
  const existing = deps.db
    .select({ id: schedule.id })
    .from(schedule)
    .where(
      and(
        eq(schedule.chiefThreadId, stepRow.buildId),
        eq(schedule.prompt, request.prompt),
        gte(schedule.createdAt, since),
      ),
    )
    .get();
  return existing !== undefined;
}

export function convertProviderSchedules(
  deps: MachineDeps,
  stepRow: StepRow,
  runtime: string,
  now: number = nowMs(),
): void {
  if (stepRow.kind !== 'chief' || stepRow.claimedAt === null) return;
  const thread = deps.db
    .select({ teamId: chiefThread.teamId })
    .from(chiefThread)
    .where(eq(chiefThread.id, stepRow.buildId))
    .get();
  if (thread === undefined) return;
  const calls = toolCallsSince(deps.db, stepRow).filter((call) => call.isError !== true);
  const providerCalls = calls.filter((call) => providerScheduleToolKind(call.name) !== null);
  if (providerCalls.length === 0) return;
  const locale = localeOfTeam(deps.db);
  const label = runtimeLabel(locale, runtime);
  const tz = ownerTimeZone(deps.db, thread.teamId);
  const cairnCreated = calls.some(isCairnScheduleCreation);
  const creations = providerCalls.filter(
    (call) => providerScheduleToolKind(call.name) === 'create',
  );

  if (creations.length === 0) {
    say(
      deps,
      stepRow,
      'manage',
      uiText(locale, 'misc.schedule.provider_tool_used', { provider: label }),
      now,
    );
    return;
  }

  creations.forEach((call, index) => {
    const request = providerScheduleRequestOf(call.name, call.arguments, now, tz);
    const title =
      request?.title ??
      (typeof call.arguments === 'object' &&
      call.arguments !== null &&
      typeof (call.arguments as { title?: unknown }).title === 'string'
        ? String((call.arguments as { title: string }).title)
        : uiText(locale, 'misc.schedule.untitled'));
    if (request === null) {
      say(
        deps,
        stepRow,
        `unparsed-${index}`,
        uiText(locale, 'misc.schedule.unparsed', { provider: label, title }),
        now,
      );
      return;
    }
    if (cairnCreated || coveredInThisTurn(deps, stepRow, request)) {
      say(
        deps,
        stepRow,
        `covered-${index}`,
        uiText(locale, 'misc.schedule.already_covered', { provider: label, title }),
        now,
      );
      return;
    }
    try {
      const created = createConverted(deps, stepRow, request, thread.teamId, tz);
      const next =
        created.nextRunAt === null
          ? ''
          : uiText(locale, 'misc.schedule.converted_next', {
              at: new Date(created.nextRunAt).toISOString(),
            });
      say(
        deps,
        stepRow,
        `converted-${index}`,
        uiText(locale, 'misc.schedule.converted', { provider: label, title, next }),
        now,
      );
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      say(
        deps,
        stepRow,
        `failed-${index}`,
        uiText(locale, 'misc.schedule.rebuild_failed', { provider: label, title, reason }),
        now,
      );
    }
  });
}
