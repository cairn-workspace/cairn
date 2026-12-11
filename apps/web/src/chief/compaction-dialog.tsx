import { cn } from 'cn';
import { createContext, type ReactNode, useContext, useEffect, useState } from 'react';
import { type CompactionSegmentMessage, fetchCompactionSegment } from '../api/compaction.js';
import { useLiveData } from '../api/provider.js';
import { BARE_MESSAGE_COL_MAX_CLS, MessageBubble } from '../components/chat/message-bubble.js';
import { Button } from '../components/ui/button.js';
import { DialogShell } from '../components/ui/dialog-shell.js';
import { Message, MessageContent } from '../components/ui/message.js';
import { ChatMarkdown } from '../detail/chat-markdown.js';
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
        <div data-testid="compaction-dialog-text" className="flex min-w-0 flex-col gap-3">
          {messages.map((message) => (
            <SegmentMessage key={message.id} message={message} />
          ))}
        </div>
      )}
    </DialogShell>
  );
}

// The original reads as the conversation it was: the owner's lines in their bubble on the
// right, everything else as the Coordinator's reply.
function SegmentMessage({ message }: { message: CompactionSegmentMessage }) {
  if (message.role === 'user') {
    return (
      <Message align="end">
        <MessageContent className={cn(BARE_MESSAGE_COL_MAX_CLS, 'flex-none items-end gap-0')}>
          <MessageBubble side="owner" className="max-w-full">
            <div className="[&>:first-child]:mt-0 [&>:last-child]:mb-0">
              <ChatMarkdown text={message.text} />
            </div>
          </MessageBubble>
        </MessageContent>
      </Message>
    );
  }
  return (
    <Message>
      <MessageContent className={cn(BARE_MESSAGE_COL_MAX_CLS, 'flex-none gap-0')}>
        <ChatMarkdown
          text={message.text}
          bubbles
          surface={(children, run) => (
            <MessageBubble side="coordinator" run={run} className="max-w-full">
              {children}
            </MessageBubble>
          )}
        />
      </MessageContent>
    </Message>
  );
}
