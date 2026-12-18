import { useQueryClient } from '@tanstack/react-query';
import { type CSSProperties, useEffect, useRef, useState } from 'react';
import { useLocation, useNavigate } from 'react-router';
import { useApiMutations, useMemories } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { NOTICE_ACTION_CLS, NoticeLine } from '../components/chat/notice-line.js';
import { Button } from '../components/ui/button.js';
import { MessageScrollerItem } from '../components/ui/message-scroller.js';
import { toastError, toastSuccess } from '../components/ui/toaster.js';
import type { ChiefStreamItem } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';
import { sameSurfaceTo } from '../nav/app-nav.js';

const SCROLLER_ITEM_STYLE: CSSProperties = { contentVisibility: 'visible' };
const EVENT_ROW_CLS = 'mt-5';

let memoryPanelPreloaded = false;

function preloadMemoryPanel(): void {
  if (memoryPanelPreloaded) return;
  memoryPanelPreloaded = true;
  void import('./memory-panel.js').catch(() => {
    memoryPanelPreloaded = false;
  });
}

export function MemoryReceiptRow({
  item,
}: {
  item: Extract<ChiefStreamItem, { kind: 'memory-receipt' }>;
}) {
  const { t } = useI18n();
  const { live, teamId } = useLiveData();
  const mutations = useApiMutations(teamId);
  const memoriesQ = useMemories(teamId, live);
  const qc = useQueryClient();
  const navigate = useNavigate();
  const { pathname, search } = useLocation();
  const [undone, setUndone] = useState(false);
  const refetchedFor = useRef<string | null>(null);
  const liveMemory =
    item.memoryId !== null ? memoriesQ.data?.find((m) => m.id === item.memoryId) : undefined;
  const resolvedPreviousContent = item.previousContent ?? liveMemory?.history?.at(-1)?.content;
  const stillActive = memoriesQ.data === undefined || liveMemory !== undefined;
  const canUndo =
    live &&
    teamId !== undefined &&
    item.memoryId !== null &&
    stillActive &&
    (item.action === 'save' || resolvedPreviousContent !== undefined);
  const busy = mutations.deleteMemory.isPending || mutations.updateMemory.isPending;

  useEffect(() => {
    if (
      !live ||
      teamId === undefined ||
      item.memoryId === null ||
      memoriesQ.data === undefined ||
      liveMemory !== undefined ||
      memoriesQ.isFetching ||
      refetchedFor.current === item.memoryId
    ) {
      return;
    }
    refetchedFor.current = item.memoryId;
    void qc.invalidateQueries({ queryKey: ['memories', teamId] });
  }, [live, teamId, item.memoryId, memoriesQ.data, liveMemory, memoriesQ.isFetching, qc]);

  const openMemory = () => {
    navigate(
      sameSurfaceTo({ pathname, search }, (next) => {
        next.set('memories', '1');
        if (item.memoryId !== null) next.set('memoryId', item.memoryId);
        return next;
      }),
    );
  };

  const undo = () => {
    if (item.memoryId === null || busy) return;
    if (item.action === 'save') {
      mutations.deleteMemory.mutate(
        { memoryId: item.memoryId },
        {
          onSuccess: () => {
            setUndone(true);
            toastSuccess(t('已撤销记忆修改'));
          },
          onError: (error) => toastError(t('撤销失败，请重试。'), error),
        },
      );
      return;
    }
    if (resolvedPreviousContent !== undefined) {
      mutations.updateMemory.mutate(
        { memoryId: item.memoryId, body: { content: resolvedPreviousContent } },
        {
          onSuccess: () => {
            setUndone(true);
            toastSuccess(t('已撤销记忆修改'));
          },
          onError: (error) => toastError(t('撤销失败，请重试。'), error),
        },
      );
    }
  };

  return (
    <MessageScrollerItem style={SCROLLER_ITEM_STYLE} className={EVENT_ROW_CLS}>
      <NoticeLine
        layout="separator"
        icon={null}
        testId="chief-memory-receipt"
        label={
          undone
            ? t('已撤销记忆：{summary}', { summary: item.summary })
            : t('已记住：{summary}', { summary: item.summary })
        }
        actions={
          !undone ? (
            <span className="inline-flex flex-none items-center gap-0.5">
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className={NOTICE_ACTION_CLS}
                data-testid="memory-receipt-view"
                onPointerEnter={preloadMemoryPanel}
                onFocus={preloadMemoryPanel}
                onClick={openMemory}
              >
                {t('查看')}
              </Button>
              {canUndo && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={busy}
                  className={NOTICE_ACTION_CLS}
                  data-testid="memory-receipt-undo"
                  onClick={undo}
                >
                  {t('撤销')}
                </Button>
              )}
            </span>
          ) : undefined
        }
      />
    </MessageScrollerItem>
  );
}
