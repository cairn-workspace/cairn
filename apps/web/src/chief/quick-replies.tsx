import { type CSSProperties, useState } from 'react';
import { Button } from '../components/ui/button.js';
import { MessageScrollerItem } from '../components/ui/message-scroller.js';
import { RingSpinner } from '../components/ui/ring-spinner.js';
import { useI18n } from '../i18n/provider.js';
import { reportFailedSend } from '../lib/report-failed-send.js';

// Suggested replies are Rex secondary capsules (plan D4): the tonal fill, no outline; hover and press come from the
// shared press rules.
const REPLY_CHIP_CLS =
  'min-h-7 pointer-coarse:h-11 pointer-coarse:min-h-11 max-w-full cursor-pointer py-0 text-left font-normal whitespace-nowrap dark:border-border';

export function QuickReplies({
  replies,
  hidden,
  onSend,
  onPreview,
}: {
  replies: readonly string[] | undefined;
  hidden: boolean;
  onSend: ((text: string) => void | Promise<void>) | undefined;
  onPreview: (text: string | null) => void;
}) {
  const { t } = useI18n();
  const [sendingIndex, setSendingIndex] = useState<number | null>(null);
  if (hidden || onSend == null || replies == null || replies.length === 0) return null;
  const send = (text: string, index: number) => {
    onPreview(null);
    setSendingIndex(index);
    Promise.resolve()
      .then(() => onSend(text))
      .catch((error: unknown) => {
        setTimeout(() => reportFailedSend(error, error), 0);
      })
      .finally(() => setSendingIndex(null));
  };
  return (
    <MessageScrollerItem className="pb-4 [content-visibility:visible]">
      <fieldset
        aria-label={t('建议回复')}
        data-testid="chief-quick-replies"
        className="m-0 mt-4 flex min-w-0 flex-wrap gap-3 border-0 p-0"
      >
        {replies.map((text, index) => (
          <Button
            key={`${index}:${text}`}
            variant="secondary"
            size="sm"
            data-testid="chief-quick-reply"
            title={text}
            style={{ '--chip-i': index } as CSSProperties}
            className={`${REPLY_CHIP_CLS} chip-enter min-w-0`}
            disabled={sendingIndex !== null}
            aria-busy={sendingIndex === index || undefined}
            onClick={() => send(text, index)}
            onPointerEnter={() => onPreview(text)}
            onPointerLeave={() => onPreview(null)}
            onFocus={() => onPreview(text)}
            onBlur={() => onPreview(null)}
          >
            {sendingIndex === index && <RingSpinner className="size-3.5 flex-none" />}
            <span className="min-w-0 truncate">{text}</span>
          </Button>
        ))}
      </fieldset>
    </MessageScrollerItem>
  );
}
