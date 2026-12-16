import type { ParsedReplyQuoteItem } from '@cairn/shared';
import { X } from 'lucide-react';
import { Fragment } from 'react';
import { IconTooltip } from '../components/icon-tooltip.js';
import { Button } from '../components/ui/button.js';
import { ChatMarkdown } from '../detail/chat-markdown.js';
import { useI18n } from '../i18n/provider.js';
import type { StagedQuote } from './reply-source-highlight.js';

const QUOTE_PILL_CLS =
  'm-0 inline-flex max-w-full min-w-0 items-center gap-1.5 rounded-full bg-tonal px-2.5 py-1 text-caption leading-4 text-content-secondary';
const REMOVE_CLS =
  'size-5 flex-none cursor-pointer rounded-full text-content-faint transition-none hover:bg-(--menu-hover) hover:text-foreground dark:hover:bg-(--menu-hover) [&_svg:not([class*="size-"])]:size-3';

export function ReplyQuoteBlock({ quote, sourceHref }: { quote: string; sourceHref?: string }) {
  return (
    <div data-testid="reply-quote" className="mb-1.5 flex max-w-full">
      <blockquote className={QUOTE_PILL_CLS}>
        <span aria-hidden className="flex-none opacity-75">
          ❝
        </span>
        <span className="min-w-0 truncate">
          {sourceHref === undefined ? (
            quote
          ) : (
            <a
              href={sourceHref}
              className="text-inherit no-underline focus-visible:outline-2 focus-visible:outline-ring"
            >
              {quote}
            </a>
          )}
        </span>
      </blockquote>
    </div>
  );
}

export function QuotedReplies({
  quotes,
  hrefFor,
}: {
  quotes: readonly ParsedReplyQuoteItem[];
  hrefFor?: (sourceMessageId: string | null) => string | undefined;
}) {
  return quotes.map((item, index) => {
    const href = hrefFor?.(item.sourceMessageId);
    return (
      <Fragment key={`${index}:${item.sourceMessageId ?? ''}`}>
        <ReplyQuoteBlock quote={item.quote} {...(href === undefined ? {} : { sourceHref: href })} />
        {item.reply !== '' && (
          <div data-testid="reply-quote-answer" className="mb-3 last:mb-0">
            <ChatMarkdown text={item.reply} />
          </div>
        )}
      </Fragment>
    );
  });
}

export function StagedQuotes({
  quotes,
  onRemove,
  onHighlight,
}: {
  quotes: readonly StagedQuote[];
  onRemove: (quote: StagedQuote) => void;
  onHighlight: (quote: StagedQuote | null) => void;
}) {
  const { t } = useI18n();
  if (quotes.length === 0) return null;
  return (
    <ul
      aria-label={t('要发送的引用')}
      data-testid="composer-quotes"
      className="m-0 mb-1.5 flex max-h-28 list-none flex-wrap items-center gap-1.5 overflow-y-auto p-0"
    >
      {quotes.map((quote) => {
        const hasReply = quote.reply !== '';
        return (
          <li
            key={quote.id}
            data-testid="composer-quote"
            className="inline-flex max-w-[min(100%,22rem)] min-w-0 items-center gap-1.5 rounded-full bg-tonal py-0.5 pr-1 pl-2.5 text-caption leading-5"
            onPointerEnter={() => onHighlight(quote)}
            onPointerLeave={() => onHighlight(null)}
            onFocus={() => onHighlight(quote)}
            onBlur={() => onHighlight(null)}
          >
            <span aria-hidden className="flex-none text-content-faint">
              ❝
            </span>
            <span
              data-testid="composer-quote-text"
              title={quote.quote}
              className={
                hasReply
                  ? 'max-w-28 min-w-0 truncate text-content-secondary'
                  : 'max-w-48 min-w-0 truncate text-content-secondary'
              }
            >
              {quote.quote}
            </span>
            {hasReply && (
              <>
                <span aria-hidden className="flex-none text-content-faint">
                  ·
                </span>
                <span
                  data-testid="composer-quote-reply"
                  title={quote.reply}
                  className="max-w-40 min-w-0 truncate font-medium text-foreground"
                >
                  {quote.reply}
                </span>
              </>
            )}
            <IconTooltip
              label={t('移除引用')}
              trigger={
                <Button
                  variant="ghost"
                  size="icon"
                  data-testid="composer-quote-remove"
                  className={REMOVE_CLS}
                  onClick={() => onRemove(quote)}
                />
              }
            >
              <X className="size-3" />
            </IconTooltip>
          </li>
        );
      })}
    </ul>
  );
}
