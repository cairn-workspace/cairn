import { createContext, type ReactNode, useContext, useEffect, useState } from 'react';
import { type CompactionSegmentMessage, fetchCompactionSegment } from '../api/compaction.js';
import { useLiveData } from '../api/provider.js';
import { Button } from '../components/ui/button.js';
import { DialogShell } from '../components/ui/dialog-shell.js';
import { useI18n } from '../i18n/provider.js';

export const CompactionOpenContext = createContext<(markerId: string) => void>(() => {});

export function useCompactionOpen(): (markerId: string) => void {
  return useContext(CompactionOpenContext);
}

export function CompactionDialogHost({
  threadId,
  children,
}: {
  threadId: string | null;
  children: ReactNode;
}) {
  const [markerId, setMarkerId] = useState<string | null>(null);
  return (
    <CompactionOpenContext value={setMarkerId}>
      {children}
      {markerId !== null && threadId !== null ? (
        <CompactionDialog
          threadId={threadId}
          markerId={markerId}
          onClose={() => setMarkerId(null)}
        />
      ) : null}
    </CompactionOpenContext>
  );
}

function CompactionDialog({
  threadId,
  markerId,
  onClose,
}: {
  threadId: string;
  markerId: string;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const { teamId } = useLiveData();
  const [messages, setMessages] = useState<CompactionSegmentMessage[]>([]);
  const [nextBefore, setNextBefore] = useState<string | null>(null);
  const [state, setState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [loadingMore, setLoadingMore] = useState(false);

  const load = async (before?: string) => {
    if (teamId === undefined) {
      setState('error');
      return;
    }
    if (before === undefined) setState('loading');
    else setLoadingMore(true);
    try {
      const page = await fetchCompactionSegment({
        teamId,
        threadId,
        markerId,
        ...(before === undefined ? {} : { before }),
      });
      setMessages((current) =>
        before === undefined ? page.messages : [...page.messages, ...current],
      );
      setNextBefore(page.nextBefore);
      setState('ready');
    } catch {
      if (before === undefined) setState('error');
    } finally {
      setLoadingMore(false);
    }
  };

  useEffect(() => {
    setMessages([]);
    setNextBefore(null);
    void load();
  }, [threadId, markerId, teamId]);

  const text = messages.map((message) => `[${message.role}] ${message.text}`).join('\n\n');

  return (
    <DialogShell
      title={t('压缩前的对话')}
      subtitle={t('这段对话已被摘要替换，下面是它的原文。')}
      open
      onClose={onClose}
      size="l"
      footer={
        nextBefore === null ? undefined : (
          <Button
            variant="ghost"
            size="sm"
            data-testid="compaction-dialog-earlier"
            disabled={loadingMore}
            onClick={() => void load(nextBefore)}
          >
            {loadingMore ? t('加载中…') : t('加载更早')}
          </Button>
        )
      }
    >
      {state === 'loading' && <p className="m-0 text-ui text-content-secondary">{t('加载中…')}</p>}
      {state === 'error' && (
        <p className="m-0 text-ui text-content-secondary" data-testid="compaction-dialog-error">
          {t('无法读取这段对话。')}
        </p>
      )}
      {state === 'ready' && messages.length === 0 && (
        <p className="m-0 text-ui text-content-secondary">{t('这段对话没有可显示的原文。')}</p>
      )}
      {state === 'ready' && messages.length > 0 && (
        <pre
          translate="no"
          data-testid="compaction-dialog-text"
          className="m-0 rounded-(--cds-radius-sm) border border-(--border) bg-(--muted) px-2.5 py-2 text-left font-mono text-code break-words whitespace-pre-wrap text-(--foreground) [word-break:break-word]"
        >
          {text}
        </pre>
      )}
    </DialogShell>
  );
}
