import { cn } from 'cn';
import { type ReactNode, useEffect, useState } from 'react';
import { useConnected } from '../../api/connection-state.js';
import { useI18n } from '../../i18n/provider.js';
import type { TVars } from '../../i18n/translate.js';
import { LogoLoader } from '../logo-loader.js';
import { Button } from '../ui/button.js';
import { TraceChevron } from './trace-parts.js';

export function useLiveSeconds(startedAt: number | null | undefined): number | null {
  const connected = useConnected();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (startedAt == null || !connected) return;
    setNow(Date.now());
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [startedAt, connected]);
  if (startedAt == null) return null;
  return Math.max(1, Math.round((now - startedAt) / 1000));
}

export function formatClock(totalSeconds: number): string {
  const minutes = Math.floor(totalSeconds / 60);
  return `${minutes}:${String(totalSeconds % 60).padStart(2, '0')}`;
}

function formatElapsedCompact(totalSeconds: number): string {
  if (totalSeconds < 60) return `${totalSeconds}s`;
  const minutes = Math.floor(totalSeconds / 60);
  const rem = totalSeconds % 60;
  return rem === 0 ? `${minutes}m` : `${minutes}m ${rem}s`;
}

const HEAD =
  'flex min-w-0 max-w-full items-center gap-1 overflow-hidden whitespace-nowrap text-(--text-secondary)';

const HEAD_SIZE = 'text-ui leading-6';

const HEAD_BTN =
  "chat-interaction h-auto min-h-0 w-fit cursor-pointer justify-start rounded-(--radius-control) border-none bg-transparent px-0 py-0.5 text-left font-normal hover:bg-transparent hover:text-(--text-secondary) dark:hover:bg-transparent dark:hover:text-(--text-secondary) aria-expanded:bg-transparent aria-expanded:text-(--text-secondary) [&_svg:not([class*='size-'])]:size-auto";

export function LivePulse({ className }: { className?: string }) {
  return (
    <span
      aria-hidden="true"
      data-testid="live-pulse"
      className={`live-pulse block size-[7px] rounded-full bg-(--text-secondary) ${className ?? ''}`}
    />
  );
}

export const TYPING_JOINED_CLS = 'rounded-es-(--radius-tile)';

const TYPING_PILL = 'inline-flex h-9 w-fit items-center gap-2 rounded-full bg-secondary px-4';

export function LiveSignal({ at, className }: { at?: number | null; className: string }) {
  const { t } = useI18n();
  const secs = useLiveSeconds(at ?? null);
  if (secs == null) return null;
  return <span className={className}>{t('最近信号：{n}s 前', { n: secs })}</span>;
}

export interface LiveRowProps {
  variant: 'detail' | 'chief';
  label: string;
  labelVars?: TVars;
  startedAt?: number | null;
  quiet?: boolean;
  disclosure?: { expand: string; collapse: string } | null;
  animateEnter?: boolean;
  typingClassName?: string;
  children?: ReactNode;
}

export function LiveRow({
  variant,
  label,
  labelVars,
  startedAt = null,
  quiet = false,
  disclosure = null,
  animateEnter = true,
  typingClassName,
  children,
}: LiveRowProps) {
  const { t } = useI18n();
  const [expanded, setExpanded] = useState(false);
  const [enterClass] = useState(() => (animateEnter ? 'reply-enter' : ''));
  const secs = useLiveSeconds(variant === 'chief' ? startedAt : null);
  const labelCls = 'chat-streaming-label truncate shimmer motion-reduce:shimmer-none';
  const body = (
    <>
      <span className={labelCls}>{t(label, labelVars)}</span>
      {disclosure != null && <TraceChevron open={expanded} />}
    </>
  );
  const testid = variant === 'detail' ? 'live-row' : undefined;
  if (variant === 'chief') {
    const labelText = t(label, labelVars);
    const elapsedText = secs != null && secs >= 5 ? formatElapsedCompact(secs) : null;
    return (
      <span
        role="status"
        aria-label={labelText}
        data-testid="typing-dots"
        className={cn(TYPING_PILL, enterClass, typingClassName, 'max-w-full')}
      >
        <LogoLoader />
        {labelText.length > 0 && (
          <span
            data-slot="live-activity"
            className="min-w-0 truncate text-ui text-(--text-secondary) shimmer motion-reduce:shimmer-none"
          >
            {labelText}
          </span>
        )}
        {elapsedText !== null && (
          <span
            data-slot="live-elapsed"
            className="shrink-0 tabular-nums text-caption text-content-secondary"
          >
            · {elapsedText}
          </span>
        )}
      </span>
    );
  }
  return (
    <div className="flex min-w-0 flex-col">
      {disclosure == null ? (
        <span className={quiet ? 'sr-only' : `${HEAD} ${HEAD_SIZE}`} data-testid={testid}>
          {body}
        </span>
      ) : (
        <Button
          variant="ghost"
          className={`${HEAD} ${HEAD_SIZE} ${HEAD_BTN}`}
          data-testid={testid}
          aria-label={t(expanded ? disclosure.collapse : disclosure.expand)}
          aria-expanded={expanded}
          onClick={() => setExpanded((v) => !v)}
        >
          {body}
        </Button>
      )}
      {disclosure != null && expanded && children}
      <LivePulse className="mt-1 ml-0.5" />
    </div>
  );
}
