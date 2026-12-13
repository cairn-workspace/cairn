import { StatusGlyph } from '@/components/status-glyph';
import React from 'react';
export const useLiveData = () => ({ live: false, teamId: 'demo' });
export const useConnected = () => true;
export const useProjects = () => ({ data: [{ id: 'drafts', name: 'Notes' }] });
const dictionary = {
  执行中: 'Running',
  待开始: 'Waiting',
  已完成: 'Done',
  项目: 'Project',
  '处理中…': 'Working…',
  已结束: 'Done',
  等待确认: 'Review',
  确认: 'Review',
  运行中: 'Running',
  '，': ', ',
};
export const useI18n = () => ({
  t: (s) => (document.documentElement.lang === 'en' ? (dictionary[s] ?? s) : s),
});
export function ThreadLink({ todoId, onClick, ...props }) {
  return (
    <a
      {...props}
      href={'#' + todoId}
      onClick={(e) => {
        e.preventDefault();
        onClick?.(e);
        window.inspectTask(todoId);
      }}
    />
  );
}
export const TodoGlanceContext = React.createContext(null);
export const ThreadUnreadContext = React.createContext(null);
export function useStartsAfter() {
  return undefined;
}
export function TaskTile({ phase, className = '' }) {
  const working = phase === 'building';
  const prev = React.useRef(phase);
  const sealed = prev.current !== phase && !working;
  React.useLayoutEffect(() => {
    prev.current = phase;
  }, [phase]);
  return (
    <span
      data-slot="task-tile"
      className={
        'grid size-5 flex-none place-items-center rounded-(--radius-tile) transition-colors duration-(--dur-fast) ' +
        (working ? 'bg-tint-working' : 'bg-tint-quiet') +
        ' ' +
        className
      }
    >
      <StatusGlyph
        kind={working ? 'working' : 'done'}
        draw={sealed}
        className={
          'size-3 transition-colors duration-(--dur-fast) ' +
          (working ? 'text-tint-working-ink' : 'text-tint-quiet-ink')
        }
      />
    </span>
  );
}
