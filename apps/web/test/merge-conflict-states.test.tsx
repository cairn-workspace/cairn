import { mainCatchUpClientMessageId, serverText } from '@cairn/shared';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, test } from 'vitest';
import { TaskChangesPanel } from '../src/board/task-changes-panel.js';
import { taskShipView } from '../src/board/task-ship.js';
import { headStatusOf } from '../src/board/task-stream-view.js';
import { taskRowCopy } from '../src/board/tasks-sections.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import type { TodoRecord } from '../src/fixtures/records.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { displayItemOfStreamRecord } from '../src/oar/stream-model.js';
import { systemInputLabel } from '../src/oar/system-input-label.js';

const project = { repoKind: 'github', baseBranch: 'main', shipInstruction: null } as const;
const receipt = {
  branch: 'cairn/task-c',
  headSha: '3f9c2ab71d04e6b5c8a9f0e1d2c3b4a5f6e7d8c9',
  ahead: 2,
  files: ['src/settings/appearance.tsx', 'src/settings/index.ts', 'src/theme.css'],
  pushed: true,
  reason: null,
};
const latest = { at: 1, receipt } as never;
const reason = '主干把设置页整页重做了，找不到放深色开关的位置';

const todo = (over: Partial<TodoRecord>) =>
  ({ id: 'todo-c', title: '设置页加深色开关', owner: 'owner', ...over }) as TodoRecord;

function render(node: React.ReactNode): string {
  return renderToStaticMarkup(
    <MemoryRouter initialEntries={['/app']}>
      <I18nProvider initialLocale="zh">
        <TooltipProvider>{node}</TooltipProvider>
      </I18nProvider>
    </MemoryRouter>,
  );
}

describe('a task that cannot merge because main moved', () => {
  test('catching up reads as ordinary running work: one row line, no changes panel, a thread marker', () => {
    const catching = todo({ phase: 'building', mergeConflict: { state: 'handing_back' } });
    expect(taskRowCopy({ todo: catching, section: 'working' }).what).toEqual({
      key: '正在接上最新主干',
    });
    const pressedMerge = { ...catching, ship: { state: 'shipping', target: 'main', at: 1 } } as const;
    expect(headStatusOf(pressedMerge, 'running', false)).toEqual({ tone: 'running', label: '运行中' });
    expect(
      taskShipView({ ship: null, project, latest, conflict: catching.mergeConflict }),
    ).toBeNull();

    const queued = todo({
      phase: 'queued',
      mergeConflict: { state: 'handing_back' },
      waitingOn: { on: 'machine', waitingFor: { machineId: 'm-dev', name: 'tw-dev' } },
    } as Partial<TodoRecord>);
    expect(taskRowCopy({ todo: queued, section: 'working' }).what.params).toEqual({
      machine: 'tw-dev',
    });

    const prompt = displayItemOfStreamRecord({
      sessionId: 's',
      runEpoch: 1,
      oarSeq: 5,
      globalSeq: 5,
      at: 5,
      kind: 'user',
      payload: { text: '在最新主干上重做', clientMessageId: mainCatchUpClientMessageId('a'.repeat(40), 'ship_1') },
    } as never);
    expect(prompt.kind).toBe('notice');
    expect(systemInputLabel('main-catch-up')).toBe('开始接上最新主干');
  });

  test('stuck says why once, keeps the task diff with the conflicting files marked, and offers no merge', () => {
    const stuck = todo({
      phase: 'waiting_merge',
      mergeConflict: { state: 'stuck', files: receipt.files.slice(0, 2), reason },
    });
    expect(taskRowCopy({ todo: stuck, section: 'needs_input' }).what).toEqual({
      key: '接不上最新主干：{reason}',
      params: { reason },
    });

    const view = taskShipView({ ship: null, project, latest, conflict: stuck.mergeConflict });
    expect(view?.state).toBe('stuck');
    if (view === null) throw new Error('stuck view missing');
    const html = render(<TaskChangesPanel sessionId="s" view={view} onClose={() => {}} />);
    expect(html).toContain('接不上最新主干');
    expect(html.split(reason).length - 1).toBe(1);
    expect(html.split('data-testid="task-changes-file-row"').length - 1).toBe(3);
    expect(html.split('data-testid="task-changes-file-conflict"').length - 1).toBe(2);
    expect(html).not.toContain('data-testid="task-ship-button"');
    expect(html).not.toContain('到对话里');

    expect(
      serverText('zh', 'merge_conflict_stuck_notice', { task: stuck.title, reason }),
    ).toBe(`任务「设置页加深色开关」接不上最新主干：${reason}`);
  });

  test('a waiting task that conflicts with the latest main says merging catches up first, and keeps its merge button', () => {
    const conflicting = todo({
      phase: 'waiting_merge',
      mergeConflict: { state: 'conflict', files: ['apps/web/src/board/board-column.tsx'] },
    });
    expect(taskRowCopy({ todo: conflicting, section: 'needs_input' })).toMatchObject({
      what: { key: '和最新主干有冲突，合并时先接上' },
      where: '到任务里查看改动并合并',
    });
    expect(
      taskShipView({ ship: null, project, latest, conflict: conflicting.mergeConflict }),
    ).toMatchObject({ state: 'ready', conflictFiles: ['apps/web/src/board/board-column.tsx'] });
  });

  test('once caught up the task is an ordinary 待合并 again', () => {
    const ready = todo({ phase: 'waiting_merge', mergeConflict: null });
    expect(taskRowCopy({ todo: ready, section: 'needs_input' }).what).toEqual({
      key: '代码改动已就绪，待合并',
    });
    expect(taskShipView({ ship: null, project, latest, conflict: null })?.state).toBe('ready');
  });
});
