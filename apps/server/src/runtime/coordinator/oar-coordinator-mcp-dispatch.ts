import { type AgentRole, assertRoleCapability, assertRoleTrustTier } from '@cairn/oar-runtime';
import {
  containsAttachmentToken,
  DISPATCH_REJECT_CODES,
  devinSweVariant,
  parseAttachmentTokenLines,
  type RouteOverride,
  renderForwardedWorkerPrompt,
  renderTaskText,
  segmentKey,
  type TaskDecision,
  type TaskSegment,
  THINKING_LEVELS,
  type ThinkingLevel,
  TODO_MODES,
  TOOL_NAMES,
  type TodoMode,
  thinkingLevelSchema,
} from '@cairn/shared';
import { and, eq, isNull } from 'drizzle-orm';
import {
  listLiveModelCatalog,
  readTopModels,
  resolveTopModelRef,
  validateLiveModelRef,
} from '../../accounts/providers/top-models.js';
import { chiefThread, machine } from '../../db/schema.js';
import { HttpError, notFound, taskArchived } from '../../lib/errors.js';
import { nowMs } from '../../lib/ids.js';
import {
  type DispatchOrigin,
  hasSubstantiveSegmentContent,
  inheritTodoRequestState,
} from '../../runtime/oar/dispatch-request-lineage.js';
import { dispatchOarWorker } from '../../runtime/oar/oar-worker-dispatch.js';
import { getTodoRow } from '../../runtime/tasks/todo-read.js';
import { upsertChiefMessage } from './coordinator-store.js';
import { describeDispatchOutcome, sanitizeDisplayMachineName } from './coordinator-tool-summary.js';
import { quotedOwnerMessage, recordMergeRequest } from './merge-authority.js';
import {
  type CoordinatorDispatchRuntime,
  createCoordinatorDispatchRuntime,
  handleMessageTask,
  handleShipTask,
  handleStopTask,
} from './oar-coordinator-mcp-task-control.js';
import {
  linkWorkerTodoAndWatch,
  recordTodoWithoutStarting,
  resolvePrerequisiteDeferredStart,
  updateRecordedTodoWithoutStarting,
} from './oar-coordinator-mcp-todo-link.js';
import {
  type CoordinatorMcpDeps,
  findTeamProjectByIdOrName,
  parseOwnerMessageIds,
  resolveDispatchTodoOrigin,
  resolveExplicitOwnerSegments,
  str,
  threadAuthorizedAttachmentIdsInText,
  validateTargetPaths,
} from './oar-coordinator-mcp-validation.js';
import { modelNamedByOwner } from './owner-named-model.js';
import { safeTaskLink } from './service.js';
import { planTaskTitle, scheduleAsyncTaskTitleRefine } from './task-title.js';

export {
  type CoordinatorDispatchRuntime,
  createCoordinatorDispatchRuntime,
  handleMessageTask,
  handleShipTask,
  handleStopTask,
};

export const DISPATCH_SCOPE_TOOL_PROPERTIES = {
  issueId: {
    type: 'string',
    description: 'Optional issue identifier for dispatch-time scope reservation.',
  },
  plannedScopes: {
    type: 'array',
    items: { type: 'string' },
    description: 'Optional repo-relative paths/prefixes to reserve against colliding workers.',
  },
} as const;

function normalizeThinkingLevelArg(
  raw: string | undefined,
  paramName: string,
): ThinkingLevel | undefined {
  if (raw === undefined) return undefined;
  const normalized = raw.trim().toLowerCase() === 'none' ? 'off' : raw.trim().toLowerCase();
  const parsed = thinkingLevelSchema.safeParse(normalized);
  if (!parsed.success) {
    throw new HttpError(
      400,
      `Invalid ${paramName} "${raw}". Valid values: ${THINKING_LEVELS.join(', ')}.`,
    );
  }
  return parsed.data;
}

function parseExplicitThinkingLevel(args: Record<string, unknown>): ThinkingLevel | undefined {
  const effort = normalizeThinkingLevelArg(str(args, 'effort'), 'effort');
  const thinkingLevel = normalizeThinkingLevelArg(str(args, 'thinkingLevel'), 'thinkingLevel');
  if (effort !== undefined && thinkingLevel !== undefined && effort !== thinkingLevel) {
    throw new HttpError(
      400,
      `effort ("${effort}") and thinkingLevel ("${thinkingLevel}") conflict; pass only one or matching values.`,
    );
  }
  return effort ?? thinkingLevel;
}

function normalizeProviderAlias(providerId: string): string {
  const trimmed = providerId.trim();
  return trimmed === 'claude' ? 'claude-code' : trimmed;
}

function canonicalModelId(providerId: string, modelId: string): string {
  return providerId === 'devin' ? (devinSweVariant(modelId)?.baseId ?? modelId) : modelId;
}

function sameModelRef(
  a: { readonly provider: string; readonly modelId: string } | null | undefined,
  b: { readonly provider: string; readonly modelId: string } | null | undefined,
): boolean {
  if (a == null || b == null) return false;
  const provA = normalizeProviderAlias(a.provider);
  const provB = normalizeProviderAlias(b.provider);
  return (
    provA === provB && canonicalModelId(provA, a.modelId) === canonicalModelId(provB, b.modelId)
  );
}

function favoriteThinkingLevelForModel(
  deps: Pick<CoordinatorMcpDeps, 'db' | 'teamId'>,
  ref: { readonly provider: string; readonly modelId: string },
): ThinkingLevel | null {
  const topModels = readTopModels(deps.db, deps.teamId).models ?? [];
  const matched = topModels.find((item) => sameModelRef(item, ref));
  return matched?.thinkingLevel ?? null;
}

function coversAllNonAttachmentLines(segText: string, quotes: readonly string[]): boolean {
  const attachmentLines = new Set(parseAttachmentTokenLines(segText).map((ref) => ref.line.trim()));
  const nonAttachmentLines = segText
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !attachmentLines.has(line));
  if (nonAttachmentLines.length === 0) return true;
  const quotedText = quotes.join('\n');
  return nonAttachmentLines.every((line) => quotedText.includes(line));
}

function mergeExplicitOwnerOrigin(
  base: DispatchOrigin,
  explicitSegments: readonly TaskSegment[],
): DispatchOrigin {
  if (explicitSegments.length === 0) return base;
  const baseSegments = base.request?.segments ?? [];
  const seenKeys = new Set(explicitSegments.map((seg) => segmentKey(seg.source)));
  const seenTexts = new Set(explicitSegments.map((seg) => seg.text.normalize('NFC').trim()));
  const tailTurnSegments = baseSegments.filter((seg) => {
    const key = segmentKey(seg.source);
    const norm = seg.text.normalize('NFC').trim();
    if (seenKeys.has(key) || seenTexts.has(norm)) return false;
    seenKeys.add(key);
    seenTexts.add(norm);
    return true;
  });
  return {
    turnOrigin: base.turnOrigin,
    request: {
      segments: [...explicitSegments, ...tailTurnSegments],
      siblings: base.request?.siblings ?? [],
      difficulty: base.request?.difficulty ?? null,
      titleSource: base.request?.titleSource ?? 'coordinator',
      titleSourceRef: base.request?.titleSourceRef ?? null,
      ...(base.request?.briefing !== undefined ? { briefing: base.request.briefing } : {}),
    },
  };
}

function isRunnerMemoryLowError(err: unknown): err is HttpError {
  return (
    err instanceof HttpError &&
    err.status === 409 &&
    (err.reason === DISPATCH_REJECT_CODES.runnerMemoryLow ||
      err.fields?.code === DISPATCH_REJECT_CODES.runnerMemoryLow)
  );
}

export async function handleDispatchTask(
  deps: CoordinatorMcpDeps,
  runtime: CoordinatorDispatchRuntime,
  args: Record<string, unknown>,
  role: AgentRole = 'coordinator',
) {
  assertRoleCapability(role, 'dispatch_tasks');
  assertRoleCapability(role, 'mutate_durable_state');
  assertRoleTrustTier(role, 'state_mutation');
  const mergeRequest = quotedOwnerMessage(deps, args, 'mergeRequestQuote');
  const dispatched = await dispatchTask(deps, runtime, args);
  if (mergeRequest !== null && 'todoId' in dispatched) {
    recordMergeRequest(deps, { todoId: dispatched.todoId }, mergeRequest);
  }
  return dispatched;
}

async function dispatchTask(
  deps: CoordinatorMcpDeps,
  runtime: CoordinatorDispatchRuntime,
  args: Record<string, unknown>,
) {
  const { dispatchDeps, machineNameOf } = runtime;
  const rawPrompt = str(args, 'prompt');
  if (args.briefing !== undefined) {
    throw new HttpError(
      400,
      'briefing is retired; pass targetPaths for known repo paths or ownerMessageIds/sourceTaskId for prior context',
    );
  }
  if (rawPrompt !== undefined && containsAttachmentToken(rawPrompt)) {
    throw new HttpError(
      400,
      'prompt must not contain attachment tokens; attachments bind automatically from owner messages',
    );
  }
  const targetPaths = validateTargetPaths(args.targetPaths);
  const rawBriefing: string | undefined = undefined;
  const title = str(args, 'title');
  const issueId = str(args, 'issueId');
  const plannedScopes = Array.isArray(args.plannedScopes)
    ? args.plannedScopes.filter(
        (item): item is string => typeof item === 'string' && item.trim() !== '',
      )
    : undefined;
  const rawMode = args.mode;
  let explicitMode: TodoMode | undefined;
  if (rawMode !== undefined) {
    if (typeof rawMode !== 'string' || !(TODO_MODES as readonly string[]).includes(rawMode)) {
      throw new HttpError(400, `mode must be one of: ${TODO_MODES.join(', ')}`);
    }
    explicitMode = rawMode as TodoMode;
  }
  const targetTodoId = str(args, 'taskId');
  const sourceTodoId = str(args, 'sourceTaskId');
  const supersedesTodoId = str(args, 'supersedesTaskId');
  const rawScopeQuotesArg = args.scopeQuotes;
  let rawScopeQuotes: string[] | undefined;
  if (rawScopeQuotesArg !== undefined) {
    if (!Array.isArray(rawScopeQuotesArg) || rawScopeQuotesArg.length === 0) {
      throw new HttpError(
        400,
        'scopeQuotes must be a non-empty array of verbatim substrings from the owner message(s)',
      );
    }
    const normalized: string[] = [];
    for (const item of rawScopeQuotesArg) {
      if (typeof item !== 'string' || item.trim() === '') {
        throw new HttpError(
          400,
          'scopeQuotes entries must be non-empty verbatim substrings from the owner message(s)',
        );
      }
      normalized.push(item.trim());
    }
    rawScopeQuotes = normalized;
  }
  if (args.start === false && rawScopeQuotes !== undefined) {
    throw new HttpError(
      400,
      'scopeQuotes scopes a Worker dispatch now; omit start: false (or use prompt/briefing to record a task)',
    );
  }
  if (
    targetTodoId !== undefined &&
    (sourceTodoId !== undefined || supersedesTodoId !== undefined)
  ) {
    throw new HttpError(
      400,
      'pass taskId to dispatch in place, or sourceTaskId/supersedesTaskId to create a new task from a prior task, not both',
    );
  }
  if (
    sourceTodoId !== undefined &&
    supersedesTodoId !== undefined &&
    sourceTodoId !== supersedesTodoId
  ) {
    throw new HttpError(400, 'sourceTaskId and supersedesTaskId must match when both are provided');
  }
  const targetTodoRow =
    targetTodoId !== undefined ? (getTodoRow({ db: deps.db }, targetTodoId) ?? null) : null;
  if (targetTodoId !== undefined) {
    if (!targetTodoRow || targetTodoRow.teamId !== deps.teamId) {
      throw notFound(`todo ${targetTodoId}`);
    }
    if (targetTodoRow.archivedAt != null) {
      throw taskArchived();
    }
  }
  const lineageTodoId = sourceTodoId ?? supersedesTodoId;
  const lineageTodoRow =
    lineageTodoId !== undefined ? (getTodoRow({ db: deps.db }, lineageTodoId) ?? null) : null;
  if (lineageTodoId !== undefined && (!lineageTodoRow || lineageTodoRow.teamId !== deps.teamId)) {
    throw notFound(`todo ${lineageTodoId}`);
  }
  const explicitOwnerMessageIds = parseOwnerMessageIds(args);
  const explicitOwner =
    explicitOwnerMessageIds !== undefined && explicitOwnerMessageIds.length > 0
      ? resolveExplicitOwnerSegments(deps, explicitOwnerMessageIds)
      : { segments: [] as TaskSegment[], attachmentIds: [] as string[] };
  const explicitMachineId = str(args, 'machineId');
  const machineId = explicitMachineId ?? targetTodoRow?.routeOverride?.machineId;
  const modelArg = str(args, 'model');
  const explicitThinkingLevel = parseExplicitThinkingLevel(args);
  const ownerModel = modelNamedByOwner(deps, modelArg, machineId);
  const ownerModelWithThinking =
    ownerModel !== null
      ? {
          ...ownerModel,
          thinkingLevel:
            explicitThinkingLevel ?? favoriteThinkingLevelForModel(deps, ownerModel) ?? null,
        }
      : null;
  const rawAutoStartAfterTaskId = str(args, 'autoStartAfterTaskId');
  if (rawAutoStartAfterTaskId !== undefined && args.start !== false) {
    throw new HttpError(400, 'autoStartAfterTaskId requires start: false');
  }
  if (args.start === false) {
    if (supersedesTodoId !== undefined) {
      throw new HttpError(
        400,
        'start: false records a task without starting it; use sourceTaskId instead of supersedesTaskId.',
      );
    }
    const prerequisiteDeferredStart = resolvePrerequisiteDeferredStart(
      deps,
      rawAutoStartAfterTaskId,
      targetTodoRow?.id,
    );
    const offlineTargetMachine =
      explicitMachineId !== undefined
        ? deps.db
            .select({ id: machine.id, name: machine.name, online: machine.online })
            .from(machine)
            .where(
              and(
                eq(machine.id, explicitMachineId),
                eq(machine.teamId, deps.teamId),
                isNull(machine.retiredAt),
              ),
            )
            .get()
        : undefined;
    const offlineDeferredStart: RouteOverride['deferredStart'] =
      offlineTargetMachine !== undefined &&
      (!offlineTargetMachine.online || !deps.machineHub.isConnected(offlineTargetMachine.id))
        ? {
            reason: 'runner_offline',
            message: `Waiting for ${offlineTargetMachine.name} to reconnect`,
            requestedAt: nowMs(),
            ...(deps.threadId ? { threadId: deps.threadId } : {}),
            ...(str(args, 'accountId') !== undefined ? { accountId: str(args, 'accountId') } : {}),
          }
        : undefined;
    const deferredStart = prerequisiteDeferredStart ?? offlineDeferredStart;
    const recordedModel =
      ownerModelWithThinking ??
      (modelArg !== undefined
        ? (() => {
            const resolved = resolveTopModelRef(deps.db, deps.teamId, modelArg, {
              ...(machineId !== undefined ? { machineId } : {}),
            });
            return resolved === null
              ? null
              : {
                  ...resolved,
                  thinkingLevel:
                    explicitThinkingLevel ?? favoriteThinkingLevelForModel(deps, resolved) ?? null,
                };
          })()
        : targetTodoRow?.routeOverride?.model !== undefined && explicitThinkingLevel !== undefined
          ? {
              provider: targetTodoRow.routeOverride.model.provider,
              modelId: targetTodoRow.routeOverride.model.modelId,
              thinkingLevel: explicitThinkingLevel,
            }
          : null);
    if (targetTodoRow !== null) {
      if (targetTodoRow.latestBuildId !== null) {
        throw new HttpError(
          400,
          'This todo already has a Worker session; use message_task to adjust it.',
        );
      }
      if (targetTodoRow.phase !== 'todo') {
        throw new HttpError(400, 'Only unstarted Up next tasks can be updated with start: false.');
      }
      const turnOrigin = mergeExplicitOwnerOrigin(
        resolveDispatchTodoOrigin(
          deps,
          rawPrompt ?? rawBriefing ?? targetTodoRow.spec ?? targetTodoRow.title ?? '',
        ),
        explicitOwner.segments,
      );
      return updateRecordedTodoWithoutStarting(deps, targetTodoRow, {
        rawPrompt,
        rawBriefing,
        ...(targetPaths !== undefined ? { targetPaths } : {}),
        title,
        projectId: str(args, 'projectId'),
        machineId: explicitMachineId,
        accountId: str(args, 'accountId'),
        model: recordedModel,
        ...(deferredStart !== undefined ? { deferredStart } : {}),
        turnOrigin,
        extraUserSpecAttachmentIds: explicitOwner.attachmentIds,
        ...(explicitMode !== undefined ? { mode: explicitMode } : {}),
      });
    }
    if (lineageTodoRow !== null) {
      const turnOrigin = mergeExplicitOwnerOrigin(
        resolveDispatchTodoOrigin(
          deps,
          rawPrompt ?? rawBriefing ?? lineageTodoRow.spec ?? lineageTodoRow.title ?? '',
        ),
        explicitOwner.segments,
      );
      const resolved = inheritTodoRequestState(
        { db: deps.db, store: deps.store, teamId: deps.teamId },
        lineageTodoRow,
        {
          rawPrompt,
          rawBriefing,
          ...(targetPaths !== undefined ? { targetPaths } : {}),
          turnOrigin,
        },
      );
      const userSpecAttachmentIds = [
        ...new Set([
          ...resolved.inheritedUserSpecAttachmentIds,
          ...explicitOwner.attachmentIds,
          ...threadAuthorizedAttachmentIdsInText(deps, resolved.storedPrompt),
        ]),
      ];
      return recordTodoWithoutStarting(deps, {
        machineId: explicitMachineId,
        accountId: str(args, 'accountId'),
        requiredCapabilities: lineageTodoRow.routeOverride?.requiredCapabilities,
        model: recordedModel,
        prompt: resolved.storedPrompt,
        title: title ?? lineageTodoRow.title,
        projectId: str(args, 'projectId') ?? lineageTodoRow.projectId ?? undefined,
        origin: resolved.origin,
        sourceTodoId: lineageTodoRow.id,
        decisions: resolved.inheritedDecisions,
        userSpecAttachmentIds,
        ...(deferredStart !== undefined ? { deferredStart } : {}),
        ...(explicitMode !== undefined ? { mode: explicitMode } : {}),
      });
    }
    const turnOrigin = mergeExplicitOwnerOrigin(
      resolveDispatchTodoOrigin(deps, rawPrompt ?? rawBriefing ?? title ?? ''),
      explicitOwner.segments,
    );
    const turnRequest = turnOrigin.request;
    const substantiveTurnRequest = turnRequest?.segments.some((seg) =>
      hasSubstantiveSegmentContent(seg, deps.teamId),
    )
      ? turnRequest
      : undefined;
    if (substantiveTurnRequest !== undefined) {
      const mergedOrigin: DispatchOrigin =
        targetPaths !== undefined
          ? {
              ...turnOrigin,
              request: { ...substantiveTurnRequest, targetPaths },
            }
          : turnOrigin;
      const renderedPrompt = renderTaskText(mergedOrigin.request ?? substantiveTurnRequest);
      const userSpecAttachmentIds = [
        ...new Set([
          ...explicitOwner.attachmentIds,
          ...threadAuthorizedAttachmentIdsInText(deps, renderedPrompt),
        ]),
      ];
      const titlePlan = planTaskTitle(title, renderedPrompt);
      const saved = recordTodoWithoutStarting(deps, {
        machineId: explicitMachineId,
        accountId: str(args, 'accountId'),
        model: recordedModel,
        prompt: renderedPrompt,
        title: titlePlan.title,
        projectId: str(args, 'projectId'),
        origin: mergedOrigin,
        userSpecAttachmentIds,
        ...(deferredStart !== undefined ? { deferredStart } : {}),
        ...(explicitMode !== undefined ? { mode: explicitMode } : {}),
      });
      if (titlePlan.needsModelRefine) {
        scheduleAsyncTaskTitleRefine(deps, {
          todoId: saved.todoId,
          initialTitle: saved.title,
          sourceText: renderedPrompt,
        });
      }
      return saved;
    }
    const recordPrompt = rawPrompt ?? rawBriefing;
    if (recordPrompt === undefined) {
      throw new HttpError(400, 'start: false needs a prompt or briefing to record.');
    }
    const userSpecAttachmentIds = [
      ...new Set([
        ...explicitOwner.attachmentIds,
        ...threadAuthorizedAttachmentIdsInText(deps, recordPrompt),
      ]),
    ];
    const titlePlan = planTaskTitle(title, recordPrompt);
    const saved = recordTodoWithoutStarting(deps, {
      machineId: explicitMachineId,
      accountId: str(args, 'accountId'),
      model: recordedModel,
      prompt: recordPrompt,
      title: titlePlan.title,
      projectId: str(args, 'projectId'),
      origin: { turnOrigin: turnOrigin.turnOrigin },
      userSpecAttachmentIds,
      ...(deferredStart !== undefined ? { deferredStart } : {}),
      ...(explicitMode !== undefined ? { mode: explicitMode } : {}),
    });
    if (titlePlan.needsModelRefine) {
      scheduleAsyncTaskTitleRefine(deps, {
        todoId: saved.todoId,
        initialTitle: saved.title,
        sourceText: recordPrompt,
      });
    }
    return saved;
  }
  const rawProjectId =
    str(args, 'projectId') ??
    targetTodoRow?.projectId ??
    lineageTodoRow?.projectId ??
    deps.projectId ??
    undefined;
  const resolvedProject =
    rawProjectId !== undefined
      ? findTeamProjectByIdOrName(deps.db, deps.teamId, rawProjectId)
      : undefined;
  const projectId = resolvedProject?.id ?? rawProjectId;
  const accountId = str(args, 'accountId') ?? targetTodoRow?.routeOverride?.accountId;
  const rawHelperPolicy = str(args, 'helperPolicy');
  const helperPolicy =
    rawHelperPolicy === 'inherit' || rawHelperPolicy === 'none' ? rawHelperPolicy : undefined;
  const clientMessageId = str(args, 'clientMessageId');
  const parsedModel =
    ownerModel ??
    (modelArg !== undefined
      ? resolveTopModelRef(deps.db, deps.teamId, modelArg, {
          ...(machineId !== undefined ? { machineId } : {}),
        })
      : null);
  if (modelArg !== undefined && parsedModel === null) {
    const slash = modelArg.trim().indexOf('/');
    const hint =
      slash > 0
        ? validateLiveModelRef(
            deps.db,
            deps.teamId,
            {
              provider: modelArg.trim().slice(0, slash).trim(),
              modelId: modelArg
                .trim()
                .slice(slash + 1)
                .trim(),
            },
            { ...(machineId !== undefined ? { machineId } : {}) },
          )
        : {
            validModels: listLiveModelCatalog(deps.db, deps.teamId, {
              ...(machineId !== undefined ? { machineId } : {}),
            }).models,
          };
    const preview = hint.validModels.slice(0, 25);
    const suffix =
      preview.length > 0
        ? ` Valid models: ${preview.join(', ')}${hint.validModels.length > preview.length ? ` (+${hint.validModels.length - preview.length} more)` : ''}. Call list_models to inspect the live catalog.`
        : ' No live models are currently advertised for this provider. Call list_models to inspect available models.';
    throw new HttpError(400, `Unknown or invalid model: ${modelArg}.${suffix}`);
  }
  const inheritedModel =
    parsedModel === null && targetTodoRow?.routeOverride?.model !== undefined
      ? {
          provider: targetTodoRow.routeOverride.model.provider,
          modelId: targetTodoRow.routeOverride.model.modelId,
          thinkingLevel: targetTodoRow.routeOverride.model.thinkingLevel ?? null,
        }
      : null;
  if (inheritedModel !== null) {
    const inheritedCatalog = listLiveModelCatalog(deps.db, deps.teamId, {
      provider: inheritedModel.provider,
      ...(machineId !== undefined ? { machineId } : {}),
    });
    if (inheritedCatalog.models.length > 0) {
      const checked = validateLiveModelRef(deps.db, deps.teamId, inheritedModel, {
        ...(machineId !== undefined ? { machineId } : {}),
      });
      if (!checked.ok) {
        const preview = checked.validModels.slice(0, 25);
        const suffix =
          preview.length > 0
            ? ` Valid models: ${preview.join(', ')}. Pass an explicit valid model to override it.`
            : ' Call list_models to inspect available models.';
        throw new HttpError(
          400,
          `Task's saved model (${inheritedModel.provider}/${inheritedModel.modelId}) is not in the live catalog.${suffix}`,
        );
      }
    }
  }
  const resolvedParsedThinkingLevel: ThinkingLevel | null =
    parsedModel !== null
      ? (explicitThinkingLevel ??
        favoriteThinkingLevelForModel(deps, parsedModel) ??
        (sameModelRef(targetTodoRow?.routeOverride?.model, parsedModel)
          ? (targetTodoRow?.routeOverride?.model?.thinkingLevel ?? null)
          : null))
      : null;
  const effectiveThinkingLevel: ThinkingLevel | null =
    parsedModel !== null
      ? resolvedParsedThinkingLevel
      : inheritedModel !== null
        ? (explicitThinkingLevel ?? inheritedModel.thinkingLevel ?? null)
        : (explicitThinkingLevel ?? null);
  const effectiveRouteModel =
    parsedModel !== null
      ? {
          provider: parsedModel.provider,
          modelId: parsedModel.modelId,
          thinkingLevel: resolvedParsedThinkingLevel,
        }
      : inheritedModel !== null
        ? {
            provider: inheritedModel.provider,
            modelId: inheritedModel.modelId,
            thinkingLevel: effectiveThinkingLevel,
          }
        : null;
  const requiredCapabilities =
    targetTodoRow?.routeOverride?.requiredCapabilities ??
    lineageTodoRow?.routeOverride?.requiredCapabilities;
  const effectiveTitle = title ?? lineageTodoRow?.title;
  const startedAt = nowMs();
  const originTodoRow = targetTodoRow ?? lineageTodoRow;
  const originFallback = rawPrompt ?? rawBriefing ?? originTodoRow?.spec ?? effectiveTitle ?? '';
  const turnOrigin = mergeExplicitOwnerOrigin(
    resolveDispatchTodoOrigin(deps, originFallback),
    explicitOwner.segments,
  );

  let finalOrigin: DispatchOrigin;
  let workerPrompt: string;
  let storedPrompt: string;
  let ownerAttachmentTexts: readonly string[];
  let inheritedAttachmentIds: readonly string[] = [];
  let inheritedDecisions: readonly TaskDecision[] = [];
  let inheritedUserSpecAttachmentIds: readonly string[] = [];

  const turnRequest = turnOrigin.request;
  const substantiveTurnRequest = turnRequest?.segments.some((seg) =>
    hasSubstantiveSegmentContent(seg, deps.teamId),
  )
    ? turnRequest
    : undefined;

  const currentTurnId = deps.turnId?.() ?? null;
  let scopedTurnSegments: TaskSegment[] | undefined;
  if (rawScopeQuotes !== undefined) {
    if (substantiveTurnRequest === undefined) {
      throw new HttpError(
        400,
        'scopeQuotes requires a current owner chat message; on automation/wake turns pass prompt instead',
      );
    }
    const ownerSegments = (turnRequest?.segments ?? []).filter((seg) => seg.author === 'owner');
    const segmentIndexMap = new Map<TaskSegment, number>();
    for (let idx = 0; idx < ownerSegments.length; idx++) {
      const seg = ownerSegments[idx];
      if (seg !== undefined) segmentIndexMap.set(seg, idx);
    }
    const groupedBySeg = new Map<TaskSegment, string[]>();
    const segmentOrder: TaskSegment[] = [];
    for (const quote of rawScopeQuotes) {
      const matched = ownerSegments.find((seg) => seg.text.includes(quote));
      if (matched === undefined) {
        throw new HttpError(
          400,
          `scopeQuotes entry "${quote.slice(0, 60)}" must be copied verbatim (exact substring) from the current owner message(s)`,
        );
      }
      let bucket = groupedBySeg.get(matched);
      if (bucket === undefined) {
        bucket = [];
        groupedBySeg.set(matched, bucket);
        segmentOrder.push(matched);
      }
      if (!bucket.includes(quote)) bucket.push(quote);
    }
    segmentOrder.sort((a, b) => (segmentIndexMap.get(a) ?? 0) - (segmentIndexMap.get(b) ?? 0));
    scopedTurnSegments = segmentOrder.map((seg) => {
      const quotes = [...(groupedBySeg.get(seg) ?? [])].sort(
        (a, b) => seg.text.indexOf(a) - seg.text.indexOf(b),
      );
      const hasExplicitAttachment = quotes.some((q) => parseAttachmentTokenLines(q).length > 0);
      const shouldInheritSegmentAttachments =
        !hasExplicitAttachment && coversAllNonAttachmentLines(seg.text, quotes);
      const segAttachments = shouldInheritSegmentAttachments
        ? parseAttachmentTokenLines(seg.text).map((ref) => ref.line.trim())
        : [];
      const combinedLines = [...quotes];
      for (const tok of segAttachments) {
        if (!combinedLines.some((line) => line.includes(tok))) combinedLines.push(tok);
      }
      return {
        ...seg,
        text: combinedLines.join('\n'),
        source: seg.source.kind === 'chat' ? { ...seg.source, span: 'quote' } : seg.source,
      };
    });
  } else if (originTodoRow === null && substantiveTurnRequest !== undefined) {
    const priorUnscoped = runtime.getUnscopedTurnDispatch(currentTurnId);
    if (priorUnscoped !== undefined) {
      throw new HttpError(
        400,
        `This turn already dispatched task "${priorUnscoped.title}" (${priorUnscoped.todoId}) with the full owner message(s). To dispatch another task from this same turn without cloning the entire prompt and attachments, pass scopeQuotes (exact verbatim substrings from the owner's message(s)).`,
      );
    }
  }

  if (originTodoRow !== null) {
    const resolved = inheritTodoRequestState(
      { db: deps.db, store: deps.store, teamId: deps.teamId },
      originTodoRow,
      {
        rawPrompt,
        rawBriefing,
        ...(targetPaths !== undefined ? { targetPaths } : {}),
        turnOrigin,
        ...(scopedTurnSegments !== undefined ? { scopedTurnSegments } : {}),
        includePriorWorkerHandoff: lineageTodoRow !== null && targetTodoRow === null,
      },
    );
    finalOrigin = resolved.origin;
    workerPrompt = resolved.workerPrompt;
    storedPrompt = resolved.storedPrompt;
    ownerAttachmentTexts = resolved.ownerAttachmentTexts;
    inheritedAttachmentIds = resolved.inheritedAttachmentIds;
    inheritedDecisions = resolved.inheritedDecisions;
    inheritedUserSpecAttachmentIds = resolved.inheritedUserSpecAttachmentIds;
  } else if (substantiveTurnRequest !== undefined) {
    const baseTurnRequest =
      scopedTurnSegments !== undefined
        ? { ...substantiveTurnRequest, segments: scopedTurnSegments }
        : substantiveTurnRequest;
    finalOrigin =
      targetPaths !== undefined
        ? { ...turnOrigin, request: { ...baseTurnRequest, targetPaths } }
        : { ...turnOrigin, request: baseTurnRequest };
    const request = finalOrigin.request ?? substantiveTurnRequest;
    workerPrompt = renderForwardedWorkerPrompt(request);
    storedPrompt = renderTaskText(request);
    ownerAttachmentTexts = request.segments
      .filter((seg) => seg.author === 'owner' && seg.source.kind !== 'answer')
      .map((seg) => seg.text);
  } else if (turnRequest !== undefined) {
    if (rawPrompt === undefined) {
      throw new HttpError(
        400,
        'The current owner message contains no task requirement. To hand off, retry, or continue an existing task, pass sourceTaskId, supersedesTaskId, or taskId so the server inherits its original requirement automatically; otherwise pass prompt for a brand-new task.',
      );
    }
    finalOrigin = { turnOrigin: turnOrigin.turnOrigin };
    workerPrompt =
      targetPaths !== undefined
        ? `${rawPrompt}\n\n[Known paths]\n${targetPaths.map((p) => `- ${p}`).join('\n')}`
        : rawPrompt;
    storedPrompt = rawPrompt;
    ownerAttachmentTexts = [];
  } else {
    if (rawPrompt === undefined) {
      throw new HttpError(
        400,
        'dispatch_task requires prompt when there is no owner message in this turn; to hand off, retry, or continue an existing task, pass sourceTaskId, supersedesTaskId, or taskId.',
      );
    }
    finalOrigin = { turnOrigin: turnOrigin.turnOrigin };
    workerPrompt =
      targetPaths !== undefined
        ? `${rawPrompt}\n\n[Known paths]\n${targetPaths.map((p) => `- ${p}`).join('\n')}`
        : rawPrompt;
    storedPrompt = rawPrompt;
    ownerAttachmentTexts = [];
  }

  const inheritedTitle = title === undefined ? originTodoRow?.title : undefined;
  const titleSourceText =
    originTodoRow !== null
      ? (rawPrompt ?? rawBriefing ?? storedPrompt)
      : scopedTurnSegments !== undefined
        ? scopedTurnSegments.map((s) => s.text).join('\n')
        : substantiveTurnRequest !== undefined
          ? renderTaskText(substantiveTurnRequest)
          : (rawPrompt ?? rawBriefing ?? storedPrompt);
  const titlePlan =
    inheritedTitle !== undefined
      ? { title: inheritedTitle, needsModelRefine: false }
      : planTaskTitle(title, titleSourceText);
  const resolvedTitle = titlePlan.title;

  const grantAttachmentIds = [
    ...new Set([
      ...threadAuthorizedAttachmentIdsInText(deps, workerPrompt),
      ...explicitOwner.attachmentIds,
      ...inheritedAttachmentIds,
    ]),
  ];
  const mergedUserSpecAttachmentIds = [
    ...new Set([
      ...inheritedUserSpecAttachmentIds,
      ...explicitOwner.attachmentIds,
      ...threadAuthorizedAttachmentIdsInText(deps, storedPrompt),
    ]),
  ];

  let dispatched: Awaited<ReturnType<typeof dispatchOarWorker>>;
  try {
    dispatched = await dispatchOarWorker(dispatchDeps, {
      prompt: workerPrompt,
      parentChiefThreadId: deps.threadId ?? null,
      title: resolvedTitle,
      ...(projectId !== undefined ? { projectId } : {}),
      ...(machineId !== undefined ? { machineId } : {}),
      ...(accountId !== undefined ? { accountId } : {}),
      ...(clientMessageId !== undefined ? { clientMessageId } : {}),
      ...(effectiveRouteModel !== null ? { routeOverrideModel: effectiveRouteModel } : {}),
      ...(explicitThinkingLevel !== undefined ? { overrideEffort: explicitThinkingLevel } : {}),
      ...(requiredCapabilities !== undefined ? { requiredCapabilities } : {}),
      ...(helperPolicy !== undefined ? { helperPolicy } : {}),
      ...(issueId !== undefined ? { issueId } : {}),
      ...(plannedScopes !== undefined && plannedScopes.length > 0 ? { plannedScopes } : {}),

      grantPromptAttachments: false,
      ...(ownerAttachmentTexts.length > 0
        ? { grantAttachmentTexts: [...ownerAttachmentTexts] }
        : {}),
      ...(grantAttachmentIds.length > 0 ? { grantAttachmentIds } : {}),
    });
  } catch (err) {
    if (isRunnerMemoryLowError(err)) {
      const deferredStart: NonNullable<RouteOverride['deferredStart']> = {
        reason: 'runner_memory_low',
        message: (err.message.trim() || 'Runner memory is critically low').slice(0, 500),
        requestedAt: nowMs(),
        ...(deps.threadId ? { threadId: deps.threadId } : {}),
        ...(accountId !== undefined ? { accountId } : {}),
      };
      const saved =
        targetTodoRow !== null &&
        targetTodoRow.latestBuildId === null &&
        targetTodoRow.phase === 'todo'
          ? updateRecordedTodoWithoutStarting(deps, targetTodoRow, {
              rawPrompt,
              rawBriefing,
              ...(targetPaths !== undefined ? { targetPaths } : {}),
              title,
              projectId: str(args, 'projectId'),
              machineId: explicitMachineId,
              model: effectiveRouteModel,
              deferredStart,
              turnOrigin,
              extraUserSpecAttachmentIds: mergedUserSpecAttachmentIds,
              ...(explicitMode !== undefined ? { mode: explicitMode } : {}),
            })
          : recordTodoWithoutStarting(deps, {
              prompt: storedPrompt,
              title: resolvedTitle,
              projectId,
              machineId,
              requiredCapabilities,
              model: effectiveRouteModel,
              deferredStart,
              origin: finalOrigin,
              ...(lineageTodoRow !== null ? { sourceTodoId: lineageTodoRow.id } : {}),
              ...(inheritedDecisions.length > 0 ? { decisions: inheritedDecisions } : {}),
              ...(mergedUserSpecAttachmentIds.length > 0
                ? { userSpecAttachmentIds: mergedUserSpecAttachmentIds }
                : {}),
              ...(explicitMode !== undefined ? { mode: explicitMode } : {}),
            });
      if (titlePlan.needsModelRefine && targetTodoRow === null) {
        scheduleAsyncTaskTitleRefine(deps, {
          todoId: saved.todoId,
          initialTitle: saved.title,
          sourceText: titleSourceText,
        });
      }
      return {
        ok: true,
        started: false,
        deferred: true,
        reason: DISPATCH_REJECT_CODES.runnerMemoryLow,
        reasonMessage: err.message,
        autoStartOnMemoryRecovery: true,
        id: saved.id,
        taskId: saved.todoId,
        todoId: saved.todoId,
        seqNum: saved.seqNum,
        title: saved.title,
        link: saved.link,
        projectId: saved.projectId,
        summary: `Runner memory is critically low (${err.message}); saved ${saved.link} under Up next and will start it automatically once memory recovers.`,
      };
    }
    throw err;
  }
  const routeOverrideUpdate: RouteOverride | undefined =
    explicitMachineId !== undefined ||
    parsedModel !== null ||
    (inheritedModel !== null && explicitThinkingLevel !== undefined)
      ? {
          ...(targetTodoRow?.routeOverride ?? {}),
          ...(explicitMachineId !== undefined && dispatched.machineId !== null
            ? { machineId: dispatched.machineId }
            : {}),
          ...(parsedModel !== null
            ? {
                model: {
                  provider: parsedModel.provider,
                  modelId: parsedModel.modelId,
                  thinkingLevel: resolvedParsedThinkingLevel,
                },
              }
            : inheritedModel !== null && explicitThinkingLevel !== undefined
              ? {
                  model: {
                    provider: inheritedModel.provider,
                    modelId: inheritedModel.modelId,
                    thinkingLevel: explicitThinkingLevel,
                  },
                }
              : {}),
        }
      : undefined;
  const linkedTodo = linkWorkerTodoAndWatch(deps, {
    workerSessionId: dispatched.workerSessionId,
    prompt: storedPrompt,
    title: resolvedTitle,
    projectId,
    parked: dispatched.status === 'parked_offline' || dispatched.status === 'rate_limited',
    origin: finalOrigin,
    ...(lineageTodoRow !== null ? { sourceTodoId: lineageTodoRow.id } : {}),
    ...(supersedesTodoId !== undefined ? { supersedesTodoId } : {}),
    ...(targetTodoId !== undefined ? { targetTodoId } : {}),
    ...(routeOverrideUpdate !== undefined ? { routeOverrideUpdate } : {}),
    ...(inheritedDecisions.length > 0 ? { inheritedDecisions } : {}),
    ...(mergedUserSpecAttachmentIds.length > 0
      ? { inheritedUserSpecAttachmentIds: mergedUserSpecAttachmentIds }
      : {}),
    mode: explicitMode ?? targetTodoRow?.mode ?? 'execute',
  });
  const todoResult =
    linkedTodo !== null
      ? {
          id: linkedTodo.id,
          taskId: linkedTodo.id,
          todoId: linkedTodo.id,
          seqNum: linkedTodo.seqNum,
          title: linkedTodo.title,
          link: safeTaskLink(linkedTodo),
          mode: linkedTodo.mode,
          projectId: linkedTodo.projectId,
          record: { projectId: linkedTodo.projectId },
        }
      : {};
  const deduplicated = dispatched.deduplicated === true;
  if (
    !deduplicated &&
    linkedTodo !== null &&
    originTodoRow === null &&
    substantiveTurnRequest !== undefined &&
    rawScopeQuotes === undefined
  ) {
    runtime.recordUnscopedTurnDispatch(currentTurnId, {
      todoId: linkedTodo.id,
      title: linkedTodo.title,
    });
  }
  let dispatchCallMessageId: string | undefined;
  if (!deduplicated && linkedTodo !== null && deps.threadId?.startsWith('chief-')) {
    const threadRow = deps.db
      .select({ id: chiefThread.id })
      .from(chiefThread)
      .where(and(eq(chiefThread.id, deps.threadId), eq(chiefThread.teamId, deps.teamId)))
      .get();
    if (threadRow) {
      dispatchCallMessageId = `dispatch-call-${dispatched.workerSessionId}`;
      const storedCall = upsertChiefMessage(deps.db, {
        id: dispatchCallMessageId,
        threadId: deps.threadId,
        projectId: linkedTodo.projectId,
        role: 'assistant',
        content: {
          kind: 'toolcall',
          call: {
            id: `dispatch-${dispatched.workerSessionId}`,
            name: TOOL_NAMES.dispatchTask,
            arguments: {
              title: linkedTodo.title,
              prompt: storedPrompt,
              ...(rawBriefing !== undefined ? { briefing: rawBriefing } : {}),
              projectId: linkedTodo.projectId,
              ...(machineId !== undefined ? { machineId } : {}),
              ...(sourceTodoId !== undefined ? { sourceTodoId } : {}),
              ...(supersedesTodoId !== undefined ? { supersedesTodoId } : {}),
            },
            result: {
              ...todoResult,
              workerSessionId: dispatched.workerSessionId,
            },
            startedAt,
            endedAt: nowMs(),
          },
        },
        createdAt: nowMs(),
      });
      deps.convHub?.publishMessage(deps.threadId, storedCall);
    }
  }
  if (titlePlan.needsModelRefine && !deduplicated && linkedTodo !== null) {
    scheduleAsyncTaskTitleRefine(deps, {
      todoId: linkedTodo.id,
      initialTitle: linkedTodo.title,
      sourceText: titleSourceText,
      ...(dispatchCallMessageId !== undefined ? { dispatchMessageId: dispatchCallMessageId } : {}),
    });
  }
  const resolvedMachineName =
    explicitMachineId === undefined
      ? null
      : sanitizeDisplayMachineName(machineNameOf(dispatched.machineId ?? machineId));
  const targetMachineId = dispatched.machineId ?? machineId;
  const targetOfflineReason =
    targetMachineId !== undefined
      ? (deps.db
          .select({ offlineReason: machine.offlineReason })
          .from(machine)
          .where(eq(machine.id, targetMachineId))
          .get()?.offlineReason ?? null)
      : null;
  const plain = describeDispatchOutcome({
    status: dispatched.status,
    machineName: resolvedMachineName,
    offlineReason: targetOfflineReason,
    ...(dispatched.modelFallback !== undefined ? { modelFallback: dispatched.modelFallback } : {}),
  });
  const dedupSummary = linkedTodo
    ? `Reused existing in-flight task "${linkedTodo.title}" (${linkedTodo.id}) instead of starting a duplicate; an identical dispatch (same title and prompt in this coordinator thread) is still active within the 2-minute dedup window.`
    : 'Reused an existing in-flight worker session instead of starting a duplicate worker (2-minute active dedup window).';
  const dedupNote =
    'No new worker was started for this call (deduplicated: true); the returned workerSessionId, taskId, and todoId belong to that existing task, not a newly created one. To add or change work on that existing task, use message_task with its taskId. To intentionally start a separate task for a different part of this turn, call dispatch_task with scopeQuotes containing the exact verbatim substring(s) for that task.';
  return {
    ...dispatched,
    ...todoResult,
    ...(resolvedMachineName !== null ? { machineName: resolvedMachineName } : {}),
    ...(parsedModel !== null ? { model: `${parsedModel.provider}/${parsedModel.modelId}` } : {}),
    ...(effectiveThinkingLevel !== null
      ? { effort: effectiveThinkingLevel, thinkingLevel: effectiveThinkingLevel }
      : {}),
    asyncDispatch: true,
    summary: deduplicated ? dedupSummary : plain.summary,
    note: deduplicated ? dedupNote : plain.note,
  };
}
