import { cn } from 'cn';
import { Check, Copy, X } from 'lucide-react';
import {
  type ComponentProps,
  type ComponentType,
  type ReactNode,
  type SVGProps,
  useId,
  useState,
} from 'react';
import { returnFocusAfterUnmount } from '../../hooks/focus-return.js';
import { useI18n } from '../../i18n/provider.js';
import { useCopiedFlash } from '../copy-icon-button.js';
import { Disclosure } from '../disclosure.js';
import { Button } from '../ui/button.js';
import { Tooltip, TooltipContent, TooltipTrigger } from '../ui/tooltip.js';
import { type NoticeDetail, NoticeDetailToggle, RawError } from './notice-line.js';

export type ComposerNoticeTone = 'neutral' | 'waiting' | 'danger';

const TONE_INK: Record<ComposerNoticeTone, string> = {
  neutral: 'text-content-secondary',
  waiting: 'text-(--waiting-ink)',
  danger: 'text-destructive',
};

export const COMPOSER_NOTICE_WRAP_CLS =
  'mx-auto mt-2 mb-2 w-[calc(100%-2rem)] max-w-chat flex-none';

export const COMPOSER_NOTICE_ACTION_CLS = 'flex-none pointer-coarse:h-11';

// A shell command to run by hand, with a copy button that confirms in place.
const composerField = () => document.querySelector<HTMLElement>('[data-compose-target]');

export function CommandLine({
  command,
  testId = 'composer-notice-command',
  copyTestId = 'composer-notice-copy',
  className = 'mt-2',
}: {
  command: string;
  testId?: string;
  copyTestId?: string;
  className?: string;
}) {
  const { t } = useI18n();
  const { copied, copy } = useCopiedFlash();
  return (
    <div
      data-testid={testId}
      className={cn(
        'flex min-w-0 items-center gap-2 rounded-(--radius-control) bg-(--prose-code-fill) py-1 pr-1 pl-3 text-left font-mono text-ui text-foreground',
        className,
      )}
    >
      <code translate="no" className="min-w-0 flex-1 [overflow-wrap:anywhere]">
        $ {command}
      </code>
      <Button
        variant="ghost"
        size="xs"
        data-testid={copyTestId}
        className="flex-none font-sans text-content-secondary pointer-coarse:h-11"
        onClick={() => copy(command)}
      >
        {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
        {copied ? t('已复制') : t('复制')}
      </Button>
    </div>
  );
}

export function ComposerNotice({
  icon: Icon,
  tone = 'neutral',
  title,
  why,
  command,
  detail,
  detailTestId,
  actions,
  onDismiss,
  dismissTestId,
  testId,
  titleTestId,
  whyTestId,
  className,
  ...rest
}: {
  icon: ComponentType<SVGProps<SVGSVGElement>>;
  tone?: ComposerNoticeTone;
  title: ReactNode;
  why: ReactNode;
  command?: string | null | undefined;
  detail?: NoticeDetail | undefined;
  detailTestId?: string | undefined;
  actions?: ReactNode;
  onDismiss?: (() => void) | undefined;
  dismissTestId?: string | undefined;
  testId?: string | undefined;
  titleTestId?: string | undefined;
  whyTestId?: string | undefined;
  className?: string | undefined;
} & Omit<ComponentProps<'div'>, 'children' | 'className' | 'role' | 'title'>) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  const detailId = useId();
  const dismiss =
    onDismiss === undefined
      ? undefined
      : () => {
          onDismiss();
          returnFocusAfterUnmount(composerField);
        };
  return (
    <div
      role="status"
      data-testid={testId}
      data-variant="card"
      data-tone={tone}
      className={cn(
        'rounded-(--radius-card) bg-card px-3.5 py-3 text-left text-ui text-foreground shadow-(--e1)',
        className ?? COMPOSER_NOTICE_WRAP_CLS,
      )}
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || dismiss === undefined) return;
        event.stopPropagation();
        dismiss();
      }}
      {...rest}
    >
      <div className="flex items-start gap-2">
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
            <div
              className={cn(
                'flex min-w-0 flex-auto items-start gap-2',
                onDismiss !== undefined && 'py-1',
              )}
            >
              <Icon aria-hidden="true" className={cn('mt-0.5 size-4 flex-none', TONE_INK[tone])} />
              <p
                data-testid={titleTestId}
                className="m-0 min-w-0 flex-1 font-semibold text-pretty [overflow-wrap:anywhere]"
              >
                {title}
              </p>
            </div>
            {(actions != null || detail !== undefined) && (
              <div className="ml-auto flex flex-wrap items-center justify-end gap-2">
                {actions}
                {detail !== undefined && (
                  <NoticeDetailToggle
                    open={open}
                    controls={detailId}
                    onToggle={() => setOpen((value) => !value)}
                    className="h-7 flex-none"
                  />
                )}
              </div>
            )}
          </div>
          <div className="pl-6">
            <p
              data-testid={whyTestId}
              className="m-0 mt-1 text-pretty text-content-secondary [overflow-wrap:anywhere]"
            >
              {why}
            </p>
            {command != null && <CommandLine command={command} />}
            {detail !== undefined && (
              <Disclosure open={open}>
                <RawError
                  id={detailId}
                  text={detail.raw}
                  lines={detail.lines}
                  testId={detailTestId ?? 'fail-raw-error'}
                />
              </Disclosure>
            )}
          </div>
        </div>
        {onDismiss !== undefined && (
          <Tooltip>
            <TooltipTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={t('收起')}
                  data-testid={dismissTestId}
                  className="-mb-0.5 mt-0.5 flex-none text-content-secondary pointer-coarse:size-11"
                  onClick={dismiss}
                >
                  <X aria-hidden="true" className="size-4" />
                </Button>
              }
            />
            <TooltipContent>{t('收起')}</TooltipContent>
          </Tooltip>
        )}
      </div>
    </div>
  );
}
