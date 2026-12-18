import type { HelperWorkspaceMode, OarSession, OarSessionStatus } from '@cairn/shared';
import { STATUS_WORDS } from '../board/status-words.js';
import type { GlyphKind } from '../components/status-glyph.js';

const ACTIVE_HELPER_STATUSES = new Set<OarSessionStatus>([
  'opening',
  'active',
  'stopping',
  'waiting_question',
  'waiting_approval',
]);

export function isActiveHelperStatus(status: OarSessionStatus): boolean {
  return ACTIVE_HELPER_STATUSES.has(status);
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

export type HelperCheckTone = 'waiting' | 'failed' | 'quiet' | 'settled';

export interface HelperCheck {
  readonly glyph: GlyphKind;
  readonly tone: HelperCheckTone;
}

export function helperCheckOf(session: Pick<OarSession, 'status' | 'queuedAt'>): HelperCheck {
  switch (session.status) {
    case 'opening':
      return { glyph: session.queuedAt != null ? 'queued' : 'working', tone: 'quiet' };
    case 'active':
    case 'stopping':
      return { glyph: 'working', tone: 'quiet' };
    case 'waiting_question':
    case 'waiting_approval':
    case 'needs_attention':
      return { glyph: 'attention', tone: 'waiting' };
    case 'failed':
      return { glyph: 'failed', tone: 'failed' };
    case 'rate_limited':
    case 'parked_offline':
      return { glyph: 'queued', tone: 'quiet' };
    case 'warm_idle':
      return { glyph: 'todo', tone: 'quiet' };
    case 'completed':
      return { glyph: 'done', tone: 'settled' };
    case 'interrupted':
    case 'disposed':
      return { glyph: 'closed', tone: 'settled' };
  }
}

const TONE_ORDER: readonly HelperCheckTone[] = ['waiting', 'failed', 'quiet', 'settled'];

export function orderHelperChecks<T extends Pick<OarSession, 'status' | 'queuedAt'>>(
  helpers: readonly T[],
): T[] {
  return TONE_ORDER.flatMap((tone) => helpers.filter((item) => helperCheckOf(item).tone === tone));
}

export function helperCheckCounts(
  helpers: readonly Pick<OarSession, 'status' | 'queuedAt'>[],
): (HelperCheck & { count: number })[] {
  const counts: (HelperCheck & { count: number })[] = [];
  for (const helper of orderHelperChecks(helpers)) {
    const check = helperCheckOf(helper);
    const same = counts.find((entry) => entry.glyph === check.glyph);
    if (same === undefined) counts.push({ ...check, count: 1 });
    else same.count += 1;
  }
  return counts;
}

export function helperStatusLabelKey(session: Pick<OarSession, 'status' | 'queuedAt'>): string {
  if (session.status === 'opening' && session.queuedAt != null) {
    return '排队中';
  }
  switch (session.status) {
    case 'opening':
      return '正在连接';
    case 'active':
      return '运行中';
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
    case 'completed':
      return '已完成';
    case 'failed':
      return '失败';
    case 'interrupted':
      return STATUS_WORDS.stopped;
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
