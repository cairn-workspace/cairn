import { cn } from 'cn';
import { useMemo, useSyncExternalStore } from 'react';
import { activityStore } from '../api/activity.js';
import { BrandGlyph } from '../components/brand-glyph.js';
import { useOptionalChiefRoot } from './chief-root-context.js';
import { useQuestionPending } from './question-pending.js';
import { chatMarkView, isActiveMark, statusMarkView } from './status-mark.js';

const NOOP_ACTIVITY_SUBSCRIBE = () => () => {};

// The Coordinator's spiral, carrying its state. `inChat` is the glyph in the conversation's own header: a failed turn
// reads idle there, its marker in the chat being the one failure notice; elsewhere (the sidebar row) it shows the X.
export function CoordinatorGlyph({
  className = 'size-5',
  inChat = false,
}: {
  className?: string;
  inChat?: boolean;
}) {
  const root = useOptionalChiefRoot();
  const questionPending = useQuestionPending();
  const chiefData = root?.surface.chiefData;
  const threadId = chiefData?.threadId ?? null;
  const activeActivity = chiefData?.running === true && threadId !== null;
  const activitySignature = useSyncExternalStore(
    activeActivity ? activityStore.subscribe : NOOP_ACTIVITY_SUBSCRIBE,
    () => {
      if (!activeActivity || threadId === null) return '';
      const act = activityStore.get(threadId);
      return act === null ? '' : `${act.phase}\0${act.tool ?? ''}`;
    },
    () => '',
  );
  const markChief = useMemo(() => {
    if (chiefData === undefined || activitySignature === '') return chiefData;
    const sep = activitySignature.indexOf('\0');
    const phase = sep >= 0 ? activitySignature.slice(0, sep) : activitySignature;
    const tool = sep >= 0 ? activitySignature.slice(sep + 1) : '';
    const baseStream = chiefData.stream ?? [];
    const idx = baseStream.findLastIndex((item) => item.kind === 'streaming');
    const existing = idx >= 0 ? baseStream[idx] : undefined;
    if (
      existing?.kind === 'streaming' &&
      (existing.blocked === true || existing.queueWait !== undefined)
    ) {
      return chiefData;
    }
    if (phase === 'tool' && tool !== '') {
      return { ...chiefData, runningTool: tool };
    }
    const clearLiveTools = (items: typeof baseStream) =>
      idx >= 0 &&
      existing?.kind === 'streaming' &&
      existing.tools?.some((row) => row.running === true)
        ? items.map((item, i) =>
            i === idx && item.kind === 'streaming' && item.tools !== undefined
              ? {
                  ...item,
                  tools: item.tools.map((row) =>
                    row.running === true ? { ...row, running: false } : row,
                  ),
                }
              : item,
          )
        : items;
    if (phase === 'responding') {
      const cleaned = clearLiveTools(baseStream);
      const stream =
        idx >= 0
          ? cleaned.map((item, i) =>
              i === idx && item.kind === 'streaming' ? { ...item, label: '模型输出中…' } : item,
            )
          : [...cleaned, { kind: 'streaming' as const, label: '模型输出中…' }];
      return { ...chiefData, runningTool: undefined, stream };
    }
    const cleaned = clearLiveTools(baseStream);
    if (chiefData.runningTool !== undefined || cleaned !== baseStream) {
      return { ...chiefData, runningTool: undefined, stream: cleaned };
    }
    return chiefData;
  }, [chiefData, activitySignature]);
  const markView = inChat ? chatMarkView : statusMarkView;
  const id = markChief === undefined ? 'idle' : markView({ chief: markChief, questionPending }).id;
  if (id === 'error')
    return (
      <svg aria-hidden="true" viewBox="0 0 16 16" className={className} data-chief-mark={id}>
        <path
          d="M4.2 4.2 11.8 11.8M11.8 4.2 4.2 11.8"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
        />
      </svg>
    );
  return (
    <span className={cn('relative inline-grid flex-none', className)} data-chief-mark={id}>
      <BrandGlyph
        busy={isActiveMark(id)}
        still
        className={cn('size-full', id === 'offline' && 'opacity-55')}
      />
    </span>
  );
}
