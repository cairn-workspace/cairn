import { cn } from 'cn';
import { Fragment, type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { useI18n } from '../i18n/provider.js';
import { copyTextWithFeedback } from '../lib/clipboard.js';
import { Button } from './ui/button.js';
import { RingSpinner } from './ui/ring-spinner.js';
import { Skeleton } from './ui/skeleton.js';
import { toastError } from './ui/toaster.js';

const COPIED_MS = 1600;

export function useCodeCopy(code: string | null, autoCopy = false) {
  const { t } = useI18n();
  const [copiedCode, setCopiedCode] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const active = useRef<{ code: string } | null>(null);
  const attempted = useRef<string | null>(null);
  useEffect(() => {
    active.current = code === null ? null : { code };
    return () => {
      active.current = null;
      clearTimeout(timer.current);
    };
  }, [code]);
  const copy = useCallback(
    (reportError: boolean) => {
      const attempt = active.current;
      if (attempt === null || attempt.code !== code) return;
      copyTextWithFeedback(
        attempt.code,
        () => {
          if (active.current !== attempt) return;
          setCopiedCode(attempt.code);
          clearTimeout(timer.current);
          timer.current = setTimeout(() => setCopiedCode(null), COPIED_MS);
        },
        (error) => {
          if (reportError && active.current === attempt) toastError(t('复制失败，请重试。'), error);
        },
      );
    },
    [code, t],
  );
  useEffect(() => {
    if (code === null) {
      attempted.current = null;
    } else if (autoCopy && attempted.current !== code) {
      attempted.current = code;
      copy(false);
    }
  }, [autoCopy, code, copy]);
  return { copied: code !== null && copiedCode === code, copy };
}

type CodeCopy = ReturnType<typeof useCodeCopy>;

export function DeviceCode({
  code,
  cells = false,
  expired = false,
  clipboard,
}: {
  code: string;
  cells?: boolean;
  expired?: boolean;
  clipboard?: CodeCopy;
}) {
  const { t } = useI18n();
  const manual = useCodeCopy(clipboard === undefined && !cells && !expired ? code : null);
  const { copied, copy } = clipboard ?? manual;
  if (cells) {
    return (
      <div
        data-testid="mcp-github-code"
        className={cn('flex items-center justify-center gap-1.5', expired && 'opacity-40')}
      >
        <span className="sr-only">{code}</span>
        {code.split('').map((char, i) =>
          /[A-Za-z0-9]/.test(char) ? (
            <span
              key={i}
              aria-hidden="true"
              className={cn(
                'flex h-12 w-9 items-center justify-center rounded-(--radius-control) border border-border-strong bg-card font-mono text-title leading-none text-foreground',
                expired && 'line-through',
              )}
            >
              {char}
            </span>
          ) : (
            <span
              key={i}
              aria-hidden="true"
              className="flex h-12 w-2 items-center justify-center font-mono text-title text-content-secondary"
            >
              {char}
            </span>
          ),
        )}
      </div>
    );
  }
  return (
    <div
      className={cn(
        'flex min-h-14 items-center gap-3 rounded-(--radius-control) bg-muted px-4 py-3 pointer-coarse:min-h-17',
        expired && 'opacity-40',
      )}
    >
      <code
        data-testid="sign-in-code"
        translate="no"
        className={cn(
          'min-w-0 flex-1 font-mono text-title [overflow-wrap:anywhere] text-foreground',
          expired && 'line-through',
        )}
      >
        {/* A command too long for the line breaks after a path separator, never inside a name. */}
        {code.split(/(?<=\/)/).map((part, i) => (
          <Fragment key={i}>
            {i > 0 && <wbr />}
            {part}
          </Fragment>
        ))}
      </code>
      {!expired && (
        <Button
          variant="secondary"
          size="xs"
          data-testid="sign-in-copy"
          className="shrink-0 px-2.5 pointer-coarse:h-11 pointer-coarse:px-3.5"
          onClick={() => copy(true)}
        >
          {copied ? t('已复制') : t('复制')}
        </Button>
      )}
    </div>
  );
}

export function SignInView({
  instruction,
  media,
  code,
  actions,
  waiting,
  failure,
  onCancel,
  cancelTestId,
  testId = 'sign-in-view',
  className,
}: {
  instruction?: ReactNode;
  media?: ReactNode;
  code?: { value: string; expired?: boolean; clipboard?: CodeCopy } | 'loading';
  actions?: ReactNode;
  waiting?: string | null;
  failure?: string | null;
  onCancel?: () => void;
  cancelTestId?: string;
  testId?: string;
  className?: string;
}) {
  const { t } = useI18n();
  return (
    <div data-testid={testId} className={cn('flex min-w-0 flex-col gap-3', className)}>
      {instruction != null && <p className="m-0 text-ui text-foreground">{instruction}</p>}
      {media != null && <div className="flex justify-center">{media}</div>}
      {code === 'loading' ? (
        <Skeleton
          aria-hidden="true"
          className="h-14 w-full rounded-(--radius-control) pointer-coarse:h-17"
        />
      ) : code !== undefined ? (
        <DeviceCode code={code.value} expired={code.expired === true} clipboard={code.clipboard} />
      ) : null}
      {actions != null && (
        <div className="flex flex-wrap items-center justify-center gap-2">{actions}</div>
      )}
      {waiting != null && waiting !== '' && (
        <div className="flex min-h-8 items-center gap-2 pointer-coarse:min-h-11">
          <RingSpinner role="presentation" aria-hidden="true" className="size-4 flex-none" />
          <span role="status" className="min-w-0 flex-1 text-ui text-content-secondary">
            {waiting}
          </span>
          {onCancel !== undefined && (
            <Button
              variant="ghost"
              size="sm"
              className="flex-none pointer-coarse:h-11"
              data-testid={cancelTestId}
              onClick={onCancel}
            >
              {t('取消')}
            </Button>
          )}
        </div>
      )}
      {failure != null && failure !== '' && (
        <p role="alert" className="m-0 text-pretty text-ui text-foreground">
          {failure}
        </p>
      )}
    </div>
  );
}
