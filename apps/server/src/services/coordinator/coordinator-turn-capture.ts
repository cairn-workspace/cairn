import { createHash } from 'node:crypto';
import { redactSecrets } from '@cairn/shared';
import { otlpTraceIdOfTurn } from '@cairn/shared/otel';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../../db/client.js';
import { build, chiefThread, coordinatorTurnSnapshot, project, todo } from '../../db/schema.js';
import { listedProjects } from '../projects/project-scope.js';
import { ownershipOf } from '../system/owner.js';
import { activeTodoScope } from '../tasks/active-records.js';
import { blockedNow } from '../tasks/blockers.js';

type StepRow = { id: string; buildId: string };

export const COORDINATOR_SNAPSHOT_SCHEMA_VERSION = 2;
export const COORDINATOR_SNAPSHOT_PAYLOAD_MAX_BYTES = 2 * 1024 * 1024;
export const COORDINATOR_SNAPSHOT_MAX_CALL_VIEWS = 128;

export const CAPTURE_TOOLS = ['projects', 'create_todo'] as const;
export type CaptureTool = (typeof CAPTURE_TOOLS)[number];

export function isCaptureTool(name: string): name is CaptureTool {
  return (CAPTURE_TOOLS as readonly string[]).includes(name);
}

const todoView = z.object({
  id: z.string(),
  projectId: z.string(),
  title: z.string(),
  phase: z.string(),
  archivedAt: z.number().nullable(),
});

const toolView = z.object({
  callId: z.string(),
  tool: z.string(),
  params: z.record(z.string(), z.unknown()),
  preCallTodos: z.array(todoView),
  result: z.unknown(),
});

const projectView = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  repoKind: z.string().nullable(),
  archivedAt: z.number().nullable(),
});

const todoClosure = z.object({
  id: z.string(),
  projectId: z.string(),
  title: z.string(),
  spec: z.string(),
  phase: z.string(),
  phaseAt: z.number(),
  archivedAt: z.number().nullable(),
  seqNum: z.number(),
  orderIndex: z.number(),
  blockedBy: z.array(z.string()).nullable(),
  latestBuildId: z.string().nullable(),
  sourceKind: z.string().nullable(),
  sourceRef: z.string().nullable(),
  request: z.unknown().nullable(),
  output: z.string(),
});

const threadClosure = z.object({
  id: z.string(),
  todoId: z.string(),
  withPlan: z.boolean(),
  prevPhase: z.string().nullable(),
  triggerSource: z.string(),
  planDocId: z.string().nullable(),
  errorMessage: z.string().nullable(),
  prUrl: z.string().nullable(),
  prNumber: z.number().nullable(),
  diffHash: z.string().nullable(),
  reportAttachmentId: z.string().nullable(),
  stop: z.unknown().nullable(),
  reportLine: z.string().nullable(),
  createdAt: z.number(),
});

const visibleClosure = z.object({
  id: z.string(),
  ownership: z
    .object({
      owner: z.string(),
      reason: z.string(),
    })
    .nullable(),
  blocks: z.boolean(),
});

const claimView = z.object({
  systemPrompt: z.string(),
  instruction: z.string().nullable(),
  trigger: z.string(),
  memories: z.array(z.string()),
  provider: z.string(),
  modelId: z.string(),
  thinkingLevel: z.string().nullable(),
  volatileText: z.string().nullable(),
  projects: z.array(projectView),
  initialTodos: z.array(todoClosure),
  initialThreads: z.array(threadClosure),
  initialVisible: z.array(visibleClosure),
});

const snapshotPayload = z.object({
  claim: claimView.nullable(),
  toolViews: z.array(toolView),
});

interface OpenToolView {
  callId: string;
  tool: CaptureTool;
  params: Record<string, unknown>;
  preCallTodos: z.infer<typeof todoView>[];
}

interface TurnCaptureState {
  open: OpenToolView[];
  views: z.infer<typeof toolView>[];
  recordCount: number;
  overLimit: boolean;
  claim: z.infer<typeof claimView> | null;
}

const liveCaptures = new Map<string, TurnCaptureState>();

export function openTurnCapture(stepId: string): TurnCaptureState {
  const existing = liveCaptures.get(stepId);
  if (existing) return existing;
  const capture: TurnCaptureState = {
    open: [],
    views: [],
    recordCount: 0,
    overLimit: false,
    claim: null,
  };
  liveCaptures.set(stepId, capture);
  return capture;
}

export function existingTurnCapture(stepId: string): TurnCaptureState | undefined {
  return liveCaptures.get(stepId);
}

export function takeTurnCapture(stepId: string): TurnCaptureState | undefined {
  const capture = liveCaptures.get(stepId);
  liveCaptures.delete(stepId);
  return capture;
}

export function captureClaimInputs(stepId: string, claim: z.infer<typeof claimView>): void {
  const capture = existingTurnCapture(stepId);
  if (capture === undefined || capture.claim !== null) return;
  capture.claim = claimView.parse(claim);
}

export function captureCoordinatorClaim(
  db: Db,
  stepId: string,
  teamId: string,
  input: {
    systemPrompt: string;
    instruction: string | null;
    trigger: string;
    memories: string[];
    provider: string;
    modelId: string;
    thinkingLevel: string | null;
    volatileText: string | null;
  },
): void {
  const capture = existingTurnCapture(stepId);
  if (capture === undefined || capture.claim !== null) return;
  const todoRows = db
    .select()
    .from(todo)
    .where(and(eq(todo.teamId, teamId), isNull(todo.archivedAt)))
    .all();
  const buildIds = todoRows.map((t) => t.latestBuildId).filter((id): id is string => id !== null);
  const initialTodos = todoRows.map((t) => ({
    id: t.id,
    projectId: t.projectId,
    title: t.title,
    spec: t.spec,
    phase: t.phase,
    phaseAt: t.phaseAt,
    archivedAt: t.archivedAt ?? null,
    seqNum: t.seqNum,
    orderIndex: t.orderIndex,
    blockedBy: t.blockedBy ?? null,
    latestBuildId: t.latestBuildId ?? null,
    sourceKind: t.sourceKind ?? null,
    sourceRef: t.sourceRef ?? null,
    request: t.request ?? null,
    output: t.output,
  }));
  const initialThreads =
    buildIds.length === 0
      ? []
      : db
          .select()
          .from(build)
          .where(inArray(build.id, buildIds))
          .all()
          .map((b) => ({
            id: b.id,
            todoId: b.todoId,
            withPlan: b.withPlan,
            prevPhase: b.prevPhase ?? null,
            triggerSource: b.triggerSource,
            planDocId: b.planDocId ?? null,
            errorMessage: b.errorMessage ?? null,
            prUrl: b.prUrl ?? null,
            prNumber: b.prNumber ?? null,
            diffHash: b.diffHash ?? null,
            reportAttachmentId: b.reportAttachmentId ?? null,
            stop: b.stop ?? null,
            reportLine: b.reportLine ?? null,
            createdAt: b.createdAt,
          }));
  const initialVisible = todoRows.map((t) => {
    const ownership = ownershipOf(db, t);
    return {
      id: t.id,
      ownership: ownership === null ? null : { owner: ownership.owner, reason: ownership.reason },
      blocks: blockedNow(db, { blockedBy: [t.id] }),
    };
  });
  const projects = db
    .select()
    .from(project)
    .where(and(listedProjects(teamId), isNull(project.archivedAt)))
    .all()
    .map((p) => ({
      id: p.id,
      name: p.name,
      description: p.description ?? null,
      repoKind: p.repoKind ?? null,
      archivedAt: p.archivedAt ?? null,
    }));
  captureClaimInputs(stepId, {
    initialTodos,
    initialThreads,
    initialVisible,
    projects,
    ...input,
  });
}

export function capturePreCallWorld(
  db: Db,
  stepId: string,
  teamId: string,
  tool: CaptureTool,
  callId: string | undefined,
  params: Record<string, unknown>,
): void {
  const capture = existingTurnCapture(stepId);
  if (capture === undefined) return;
  if (capture.views.length + capture.open.length >= COORDINATOR_SNAPSHOT_MAX_CALL_VIEWS) {
    capture.overLimit = true;
    return;
  }
  const preCallTodos = db
    .select()
    .from(todo)
    .where(and(eq(todo.teamId, teamId), activeTodoScope(db)))
    .all()
    .map((row) => ({
      id: row.id,
      projectId: row.projectId,
      title: row.title,
      phase: row.phase,
      archivedAt: row.archivedAt ?? null,
    }));
  capture.open.push({ callId: callId ?? '', tool, params, preCallTodos });
}

export function captureToolResult(stepId: string, tool: CaptureTool, result: unknown): void {
  const capture = existingTurnCapture(stepId);
  if (capture === undefined) return;
  const open = capture.open.pop();
  if (open === undefined || open.tool !== tool) {
    if (open !== undefined) capture.open.push(open);
    return;
  }
  capture.views.push({ ...open, result });
}

function toolViewForSecretScan(view: z.infer<typeof toolView>, chiefId: string | undefined) {
  if (view.tool !== 'create_todo' || typeof view.result !== 'string' || chiefId === undefined)
    return view;
  const result = z.record(z.string(), z.unknown()).parse(JSON.parse(view.result));
  if (JSON.stringify(result) !== view.result) throw new Error('noncanonical tool result');
  const { sourceBuildId, ...rest } = result;
  return { ...view, result: sourceBuildId === chiefId ? rest : result };
}

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .filter(([, v]) => v !== undefined)
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

export function sealCoordinatorTurnSnapshot(
  db: Db,
  stepRow: StepRow,
  teamId: string,
  outcome: 'success' | 'failed' | 'stopped',
  capturedAt: number,
): void {
  const capture = takeTurnCapture(stepRow.id);
  const existing = db
    .select()
    .from(coordinatorTurnSnapshot)
    .where(eq(coordinatorTurnSnapshot.turnId, stepRow.id))
    .get();
  if (existing !== undefined) return;
  if (capture === undefined) return;
  const base = {
    turnId: stepRow.id,
    teamId,
    sourceTraceId: otlpTraceIdOfTurn(stepRow.id),
    schemaVersion: COORDINATOR_SNAPSHOT_SCHEMA_VERSION,
    outcome,
    capturedAt,
    expiresAt: capturedAt + 30 * 86_400_000,
  };
  try {
    if (capture.overLimit) throw new Error('capture view or record limit crossed');
    const parsed = snapshotPayload.parse({ claim: capture.claim, toolViews: capture.views });
    const thread = db
      .select({ chiefId: chiefThread.chiefId })
      .from(chiefThread)
      .where(and(eq(chiefThread.id, stepRow.buildId), eq(chiefThread.teamId, teamId)))
      .get();
    const viewsRedacted = redactSecrets(
      parsed.toolViews.map((view) => toolViewForSecretScan(view, thread?.chiefId)),
    );
    if (viewsRedacted.count !== 0) throw new Error('tool views contain credentials');
    const payloadText = JSON.stringify(parsed);
    if (Buffer.byteLength(payloadText, 'utf8') > COORDINATOR_SNAPSHOT_PAYLOAD_MAX_BYTES)
      throw new Error('payload limit exceeded');
    db.insert(coordinatorTurnSnapshot)
      .values({
        ...base,
        status: 'sealed',
        reason: null,
        redactionCount: viewsRedacted.count,
        payloadBytes: Buffer.byteLength(payloadText, 'utf8'),
        digest: createHash('sha256')
          .update(canonical(JSON.parse(payloadText)))
          .digest('hex'),
        payload: payloadText,
      })
      .run();
  } catch {
    try {
      db.insert(coordinatorTurnSnapshot)
        .values({
          ...base,
          status: 'unusable',
          reason: 'capture bounds or serialization exceeded',
          redactionCount: 0,
          payloadBytes: 0,
          digest: null,
          payload: null,
        })
        .run();
    } catch (err) {
      console.warn('[coordinator-turn-capture] failed to persist unusable turn snapshot', {
        turnId: base.turnId,
        err: err instanceof Error ? err.message : String(err),
      });
    }
  }
}
