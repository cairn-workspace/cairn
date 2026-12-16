import { describe, expect, test } from 'vitest';
import {
  buildDeliveryBindings,
  chiefShipReceiptViewOf,
  collectPendingMergeItems,
  deliveryMessageMapFromStream,
  readDeliveryFlowMode,
  readMergeNavMode,
  type ShipProjectMeta,
} from '../src/chief/chief-delivery.js';
import { groupThreadEvents } from '../src/chief/thread-activity.js';
import { chiefDeliveryLab } from '../src/fixtures/chief-delivery-lab.js';
import { parseFenceDiffFiles } from '../src/lib/diff-format.js';
import { parseChatMarkdown } from '../src/lib/markdown.js';

const PROJECTS = new Map<string, Partial<ShipProjectMeta>>([
  ['proj-cairn', { id: 'proj-cairn', name: 'cairn', repoKind: 'github', baseBranch: 'main' }],
]);

describe('chief delivery markdown composition', () => {
  test('groups consecutive image attachments into unframed side-by-side comparison', () => {
    const blocks = parseChatMarkdown(
      [
        '视觉对照：',
        '',
        '![改前：固定大卡片](attachment:t-del/before.png) ![改后：原生自由流](attachment:t-del/after.png)',
      ].join('\n'),
    );
    expect(blocks).toHaveLength(2);
    expect(blocks[0]).toEqual({ kind: 'para', segments: [{ text: '视觉对照：' }] });
    expect(blocks[1]).toEqual({
      kind: 'image-compare',
      items: [
        { name: '改前：固定大卡片', key: 't-del/before.png' },
        { name: '改后：原生自由流', key: 't-del/after.png' },
      ],
    });
  });

  test('renders standalone HTML attachment link as a prototype entry row', () => {
    const blocks = parseChatMarkdown('[交互原型：单行回执](attachment:t-del/proto.html)');
    expect(blocks).toEqual([
      {
        kind: 'prototype-entry',
        name: '交互原型：单行回执',
        key: 't-del/proto.html',
      },
    ]);
  });

  test('parses multi-file diff fences for collapsible inline display', () => {
    const files = parseFenceDiffFiles(
      [
        '--- a/src/a.ts',
        '+++ b/src/a.ts',
        '@@ -1,2 +1,3 @@',
        ' const a = 1;',
        '+const b = 2;',
        '--- a/src/b.ts',
        '+++ b/src/b.ts',
        '@@ -4,1 +4,2 @@',
        '+const c = 3;',
      ].join('\n'),
    );
    expect(files).toHaveLength(2);
    expect(files[0]?.path).toBe('src/a.ts');
    expect(files[0]?.additions).toBe(1);
    expect(files[1]?.path).toBe('src/b.ts');
  });
});

describe('chief ship eligibility and delivery bindings', () => {
  test('omits ship receipts for non-code, failed, archived, or changeless tasks', () => {
    const map = new Map(chiefDeliveryLab.todos.map((todo) => [todo.id, todo]));
    const project = PROJECTS.get('proj-cairn');
    expect(chiefShipReceiptViewOf(map.get('t-del-conclusion')!, project)).toBeNull();
    expect(chiefShipReceiptViewOf(map.get('t-del-research')!, project)).toBeNull();
    expect(chiefShipReceiptViewOf(map.get('t-del-proto')!, project)).toBeNull();
    expect(chiefShipReceiptViewOf(map.get('t-del-fail')!, project)).toBeNull();
    expect(chiefShipReceiptViewOf(map.get('t-del-active')!, project)).toBeNull();
    expect(chiefShipReceiptViewOf(map.get('t-del-ui')!, project)).toEqual({
      state: 'ready',
      target: 'main',
      custom: false,
    });
    expect(chiefShipReceiptViewOf(map.get('t-del-shipped')!, project)).toEqual({
      state: 'shipped',
      target: 'main',
      headSha: 'a4f92c1e8b304d7c12a0f98c3e1240a7b1123c90',
    });
    expect(chiefShipReceiptViewOf(map.get('t-del-pr')!, project)).toEqual({
      state: 'pull-request',
      prUrl: 'https://github.com/cairn/cairn/pull/418',
      reason: 'main 开启了分支保护，已推送任务分支并创建 PR。',
    });
    expect(chiefShipReceiptViewOf(map.get('t-del-mixed')!, project)).toEqual({
      state: 'failed',
      target: 'main',
      reason: 'rebase conflict in apps/web/src/board/home-c.tsx',
    });
  });

  test('binds delivery anchors and ship receipts only on reporting turns, not dispatch rows', () => {
    const stream = chiefDeliveryLab.chief?.stream ?? [];
    const grouped = groupThreadEvents(stream.map((item, i) => ({ item, i })));
    const dispatchRow = grouped.find((g) => g.item.kind === 'robot' && g.item.id === 'm-del-dispatch')!.item;
    const uiRow = grouped.find((g) => g.item.kind === 'robot' && g.item.id === 'm-del-ui')!.item;
    const started = new Map([[dispatchRow, ['t-del-ui', 't-del-perf', 't-del-mixed']]]);
    const { byItem, deliveryMessageByTodoId } = buildDeliveryBindings(
      grouped,
      started,
      chiefDeliveryLab.todos,
      PROJECTS,
    );
    expect(byItem.has(dispatchRow)).toBe(false);
    expect(byItem.get(uiRow)?.anchorTodo?.id).toBe('t-del-ui');
    expect(byItem.get(uiRow)?.anchorProjectName).toBe('cairn');
    expect(byItem.get(uiRow)?.shipItems).toHaveLength(1);
    expect(deliveryMessageByTodoId.get('t-del-ui')).toBe('m-del-ui');
    expect(deliveryMessageByTodoId.get('t-del-mixed')).toBe('m-del-mixed');
  });

  test('collects pending merges newest-first and resolves stream locations', () => {
    const stream = chiefDeliveryLab.chief?.stream ?? [];
    const map = deliveryMessageMapFromStream(stream, chiefDeliveryLab.todos);
    const pending = collectPendingMergeItems(chiefDeliveryLab.todos, PROJECTS, map);
    expect(pending.map((item) => item.todo.id)).toEqual(['t-del-mixed', 't-del-perf', 't-del-ui']);
    expect(pending.map((item) => item.deliveryMessageId)).toEqual([
      'm-del-mixed',
      'm-del-perf',
      'm-del-ui',
    ]);
  });

  test('parses experiment query params with recommended defaults', () => {
    expect(readDeliveryFlowMode('')).toBe('unframed');
    expect(readDeliveryFlowMode('?deliveryFlow=unframed')).toBe('unframed');
    expect(readDeliveryFlowMode('?deliveryFlow=anchor')).toBe('anchor');
    expect(readMergeNavMode('')).toBe('panel');
    expect(readMergeNavMode('?mergeNav=inline')).toBe('inline');
    expect(readMergeNavMode('?mergeNav=panel')).toBe('panel');
  });

  test('keeps chief-delivery-lab messages free of #seq references', () => {
    const stream = chiefDeliveryLab.chief?.stream ?? [];
    for (const item of stream) {
      if (item.kind !== 'robot' || item.markdown === undefined) continue;
      expect(item.markdown).not.toMatch(/#\d+/);
    }
  });
});
