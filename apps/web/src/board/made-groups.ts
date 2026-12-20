import type { ArtifactKind, ArtifactListEntry } from '@cairn/shared';
import { dayIndex } from './rel-time.js';

export type MadeKindGroup =
  | 'document'
  | 'design'
  | 'page'
  | 'diagram'
  | 'whiteboard'
  | 'image'
  | 'video'
  | 'sheet'
  | 'code'
  | 'other';

export type MadeGroupKey = MadeKindGroup | 'earlier';

const GROUP_ORDER: readonly MadeGroupKey[] = [
  'document',
  'design',
  'page',
  'diagram',
  'whiteboard',
  'image',
  'video',
  'sheet',
  'code',
  'other',
  'earlier',
];

const GROUP_OF_KIND: Readonly<Record<ArtifactKind, MadeKindGroup>> = {
  document: 'document',
  pdf: 'document',
  docx: 'document',
  design: 'design',
  page: 'page',
  diagram: 'diagram',
  whiteboard: 'whiteboard',
  image: 'image',
  video: 'video',
  sheet: 'sheet',
  code: 'code',
  other: 'other',
};

export const MADE_EARLIER_DAYS = 7;

export const MADE_GROUP_LABEL: Record<MadeGroupKey, string> = {
  document: '文档',
  design: '设计',
  page: '网页',
  diagram: '图表',
  whiteboard: '白板',
  image: '图片',
  video: '视频',
  sheet: '表格',
  code: '代码',
  other: '其他',
  earlier: '更早',
};

export function madeGroupOf(entry: Pick<ArtifactListEntry, 'kind'>): MadeKindGroup {
  return GROUP_OF_KIND[entry.kind];
}

export interface MadeGroup<T> {
  key: MadeGroupKey;
  items: T[];
}

export function groupMade<T extends Pick<ArtifactListEntry, 'kind' | 'updatedAt'>>(
  items: readonly T[],
  now: number,
): MadeGroup<T>[] {
  const byKey = new Map<MadeGroupKey, T[]>();
  for (const item of [...items].sort((a, b) => b.updatedAt - a.updatedAt)) {
    const key =
      dayIndex(now) - dayIndex(item.updatedAt) >= MADE_EARLIER_DAYS ? 'earlier' : madeGroupOf(item);
    const group = byKey.get(key);
    if (group === undefined) byKey.set(key, [item]);
    else group.push(item);
  }
  return GROUP_ORDER.flatMap((key) => {
    const group = byKey.get(key);
    return group === undefined ? [] : [{ key, items: group }];
  });
}

export function matchesMadeQuery(fields: readonly (string | undefined)[], query: string): boolean {
  const needle = query.trim().toLowerCase();
  if (needle === '') return true;
  return fields.join('\n').toLowerCase().includes(needle);
}
