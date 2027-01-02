import { type ModelRequest, OAR_HARNESS_RUNTIME_IDS } from '@cairn/oar-runtime';
import {
  type DeployRecord,
  isChiefSideThreadId,
  redactSecrets,
  type StepFailureCode,
  type StepKind,
} from '@cairn/shared';
import type {
  PromptCacheAuditEntry,
  PromptCacheAuditSummary,
} from '@cairn/shared/prompt-cache-audit';
import { and, desc, eq, isNull, notLike, sql } from 'drizzle-orm';
import { chiefThread, type machine } from '../../db/schema.js';
import { notFound } from '../../lib/errors.js';
import type { MachineDeps } from '../../machines/machine-deps.js';
import { selectActiveTeamMachines } from '../../machines/machine-display.js';
import type { ShadowCompactionInspection } from '../../runtime/conversations/shadow-compaction.js';
import { readDeployStatus } from '../../system/deploy-status.js';
import { readServerVersionInfo } from '../../system/server-version.js';
import { coordinatorCacheAuditSnapshot } from './coordinator-mode.js';
import { COORDINATOR_CORE_TOOL_NAMES, coordinatorToolNames } from './oar-coordinator-mcp.js';
import type { CoordinatorHarnessReport } from './oar-coordinator-supervisor.js';
import type { TtftMetricsSummary } from './ttft-metrics.js';

function teamMachines(
  db: CoordinatorDiagnosticsDepsDb,
  teamId: string,
): Array<typeof machine.$inferSelect> {
  return selectActiveTeamMachines(db, teamId).sort(
    (a, b) =>
      (b.lastSeenAt ?? Number.NEGATIVE_INFINITY) - (a.lastSeenAt ?? Number.NEGATIVE_INFINITY),
  );
}

type CoordinatorDiagnosticsDepsDb = Parameters<typeof coordinatorToolNames>[0];

export interface CoordinatorDiagnosticsMachineTool {
  name: string;
  ready: boolean;
  unavailableReason?: string;
}

export interface CoordinatorDiagnosticsMachine {
  id: string;
  name: string;
  kind: string;
  online: boolean;
  hubConnected: boolean;
  latestCliVersion: string | null;
  capabilities: {
    tools: CoordinatorDiagnosticsMachineTool[];
    mcpServers: string[];
    skills: string[];
  };
}

export interface CoordinatorDiagnosticsFailure {
  stepId: string;
  buildId: string;
  kind: StepKind;
  status: 'failed';
  failureCode: StepFailureCode | null;
  errorMessage: string | null;
  createdAt: number;
  finishedAt: number | null;
  traceId: string;
}

export interface CoordinatorDiagnostics {
  deploy: DeployRecord | null;
  serverVersion: { version: string | null; commit: string | null };
  threadId: string | null;
  coordinator: {
    offeredToolCount: number;
    offeredTools: string[];
    coreToolsPresent: boolean;
    missingCoreTools: string[];
    harnesses: string[];
    harness: CoordinatorHarnessReport | null;
    shadowCompaction?: ShadowCompactionInspection | null;
    lastModelRequest?: ModelRequest | null;
  };
  machines: CoordinatorDiagnosticsMachine[];
  recentFailures: CoordinatorDiagnosticsFailure[];
  cacheAudit: {
    summary: PromptCacheAuditSummary;
    recent: PromptCacheAuditEntry[];
  };
  ttftMetrics?: {
    live: TtftMetricsSummary;
    persisted: TtftMetricsSummary;
  };
}

function resolveDiagnosticsThread(
  deps: Pick<MachineDeps, 'db'> & { user?: { id: string } },
  teamId: string,
  threadId?: string,
): typeof chiefThread.$inferSelect | null {
  const requested = threadId?.trim();
  if (requested !== undefined && requested !== '') {
    const row = deps.db
      .select()
      .from(chiefThread)
      .where(and(eq(chiefThread.id, requested), eq(chiefThread.teamId, teamId)))
      .get();
    if (row === undefined || isChiefSideThreadId(row.id)) {
      throw notFound(`chief thread ${requested}`);
    }
    return row;
  }
  const baseWhere = [
    eq(chiefThread.teamId, teamId),
    isNull(chiefThread.archivedAt),
    isNull(chiefThread.projectId),
    notLike(chiefThread.id, 'chief-digest-%'),
    notLike(chiefThread.id, 'chief-memory-%'),
  ];
  if (deps.user?.id !== undefined) {
    const ownMain = deps.db
      .select()
      .from(chiefThread)
      .where(
        and(...baseWhere, eq(chiefThread.userId, deps.user.id), isNull(chiefThread.archivedAt)),
      )
      .orderBy(desc(chiefThread.updatedAt), desc(chiefThread.createdAt), desc(sql`rowid`))
      .limit(1)
      .get();
    if (ownMain !== undefined) return ownMain;
  }
  return (
    deps.db
      .select()
      .from(chiefThread)
      .where(and(...baseWhere, isNull(chiefThread.archivedAt)))
      .orderBy(desc(chiefThread.updatedAt), desc(chiefThread.createdAt), desc(sql`rowid`))
      .limit(1)
      .get() ?? null
  );
}

export function buildCoordinatorDiagnostics(
  deps: Pick<MachineDeps, 'db' | 'machineHub'> & {
    user?: { id: string };
    deployRecordPath?: string;
    cacheAuditSnapshot?: (threadId?: string) => {
      summary: PromptCacheAuditSummary;
      recent: PromptCacheAuditEntry[];
    };
    harnessReport?: (threadId: string) => CoordinatorHarnessReport | null;
    shadowCompaction?: (threadId: string) => ShadowCompactionInspection | null;
    ttftMetrics?: (threadId: string | null) => {
      live: TtftMetricsSummary;
      persisted: TtftMetricsSummary;
    } | null;
    lastModelRequest?: ModelRequest | null;
  },
  teamId: string,
  threadId?: string,
  options: { routerTools?: boolean } = {},
): CoordinatorDiagnostics {
  const threadRow = resolveDiagnosticsThread(deps, teamId, threadId);
  void options;
  const offeredTools = [...new Set(coordinatorToolNames(deps.db, teamId))].sort();
  const offeredSet = new Set(offeredTools);
  const missingCoreTools = COORDINATOR_CORE_TOOL_NAMES.filter(
    (name) => !offeredSet.has(name),
  ).sort();
  const machines: CoordinatorDiagnosticsMachine[] = teamMachines(deps.db, teamId).map((row) => ({
    id: row.id,
    name: row.name,
    kind: row.kind,
    online: row.online,
    hubConnected: deps.machineHub.isConnected(row.id),
    latestCliVersion: row.latestCliVersion ?? null,
    capabilities: {
      tools: (row.capabilities?.machineTools ?? []).map((tool) => ({
        name: tool.name,
        ready: tool.ready,
        ...(tool.unavailableReason !== undefined
          ? { unavailableReason: tool.unavailableReason }
          : {}),
      })),
      mcpServers: row.capabilities?.mcpServers ?? [],
      skills: row.capabilities?.skills ?? [],
    },
  }));
  // Coordinator turns no longer persist per-step failure rows once the legacy
  // step queue was retired; diagnostics report no recent failures until the
  // replacement runtime records them.
  const recentFailures: CoordinatorDiagnosticsFailure[] = [];
  return redactSecrets({
    deploy: readDeployStatus(deps.deployRecordPath).deployed,
    serverVersion: readServerVersionInfo({ deployRecordPath: deps.deployRecordPath }),
    threadId: threadRow?.id ?? null,
    coordinator: {
      offeredToolCount: offeredTools.length,
      offeredTools,
      coreToolsPresent: missingCoreTools.length === 0,
      missingCoreTools,
      harnesses: [...OAR_HARNESS_RUNTIME_IDS],
      harness: threadRow === null ? null : (deps.harnessReport?.(threadRow.id) ?? null),
      ...(deps.shadowCompaction !== undefined
        ? { shadowCompaction: threadRow === null ? null : deps.shadowCompaction(threadRow.id) }
        : {}),
      ...(deps.lastModelRequest !== undefined ? { lastModelRequest: deps.lastModelRequest } : {}),
    },
    machines,
    recentFailures,
    cacheAudit: (deps.cacheAuditSnapshot ?? coordinatorCacheAuditSnapshot)(threadRow?.id),
    ...(() => {
      const metrics = deps.ttftMetrics?.(threadRow?.id ?? null) ?? null;
      return metrics !== null ? { ttftMetrics: metrics } : {};
    })(),
  }).value as CoordinatorDiagnostics;
}
