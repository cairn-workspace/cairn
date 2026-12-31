import { createHash } from 'node:crypto';
import { redactSecrets } from '@cairn/shared';
import { otlpTraceIdOfTurn } from '@cairn/shared/otel';
import { and, eq } from 'drizzle-orm';
import { z } from 'zod';
import type { Db } from '../../db/client.js';
import { chiefThread, coordinatorTurnSnapshot } from '../../db/schema.js';

type StepRow = { id: string; buildId: string };

const COORDINATOR_SNAPSHOT_SCHEMA_VERSION = 2;
const COORDINATOR_SNAPSHOT_PAYLOAD_MAX_BYTES = 2 * 1024 * 1024;

const todoView = z.object({
  id: z.string(),
  projectId: z.string().nullable(),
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
  projectId: z.string().nullable(),
  title: z.string(),
  spec: z.string(),
  phase: z.string(),
  phaseAt: z.number(),
  archivedAt: z.number().nullable(),
  seqNum: z.number(),
  orderIndex: z.number(),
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
  tool: string;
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

function takeTurnCapture(stepId: string): TurnCaptureState | undefined {
  const capture = liveCaptures.get(stepId);
  liveCaptures.delete(stepId);
  return capture;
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
