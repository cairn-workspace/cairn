import type { HelperWorkspaceMode, OarSession, OarSessionStatus } from '@cairn/shared';
import { STATUS_WORDS } from '../board/status-words.js';
import { type EndPhase, taskStatus } from '../phase.js';

const ACTIVE_HELPER_STATUSES = new Set<OarSessionStatus>([
  'opening',
  'active',
  'stopping',
  'waiting_question',
  'waiting_approval',
]);

const COMPLETED_HELPER_STATUSES = new Set<OarSessionStatus>([
  'completed',
  'interrupted',
  'disposed',
]);

export type SessionEndStatus = 'completed' | 'failed' | 'interrupted';

const SESSION_END_PHASE: Record<SessionEndStatus, EndPhase> = {
  completed: 'done',
  failed: 'failed',
  interrupted: 'stopped',
};

export function isSessionEndStatus(status: OarSessionStatus): status is SessionEndStatus {
  return status in SESSION_END_PHASE;
}

export function sessionEndWord(status: SessionEndStatus): string {
  return taskStatus(SESSION_END_PHASE[status]).word;
}

export function isActiveHelperStatus(status: OarSessionStatus): boolean {
  return ACTIVE_HELPER_STATUSES.has(status);
}

export function isCompletedHelperStatus(status: OarSessionStatus): boolean {
  return COMPLETED_HELPER_STATUSES.has(status);
}

export function groupHelpersByParent(
  sessions: readonly OarSession[],
): ReadonlyMap<string, readonly OarSession[]> {
  const grouped = new Map<string, OarSession[]>();
  for (const item of sessions) {
    if (item.kind !== 'helper') continue;
    const parentId = item.parentSessionId?.trim() ?? '';
    if (parentId === '') continue;
    const existing = grouped.get(parentId);
    if (existing === undefined) {
      grouped.set(parentId, [item]);
    } else {
      existing.push(item);
    }
  }
  return grouped;
}

export function helperWorkspaceModeLabelKey(
  mode: HelperWorkspaceMode | null | undefined,
): '共享' | '独立' {
  return mode === 'own' ? '独立' : '共享';
}

export function helperStatusLabelKey(session: Pick<OarSession, 'status' | 'queuedAt'>): string {
  if (session.status === 'opening' && session.queuedAt != null) {
    return STATUS_WORDS.queued;
  }
  if (isSessionEndStatus(session.status)) return sessionEndWord(session.status);
  switch (session.status) {
    case 'opening':
      return '正在连接';
    case 'active':
      return STATUS_WORDS.running;
    case 'stopping':
      return '正在停止';
    case 'waiting_question':
    case 'waiting_approval':
    case 'needs_attention':
      return '需要处理';
    case 'rate_limited':
      return '已限流';
    case 'parked_offline':
      return '离线';
    case 'warm_idle':
      return '已连接';
    case 'disposed':
      return '已过期';
  }
}

export interface NativeSubagentSummary {
  readonly id: string;
  readonly agentPath: readonly string[];
  readonly label: string;
}

export function nativeSubagentsOf(paths: readonly (readonly string[])[]): NativeSubagentSummary[] {
  return paths.map((agentPath) => {
    const id = agentPath.join(' / ');
    return { id, agentPath, label: agentPath[agentPath.length - 1] ?? id };
  });
}
