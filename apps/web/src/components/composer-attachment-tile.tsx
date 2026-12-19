import { cn } from 'cn';
import { CircleAlert, Play, X } from 'lucide-react';
import type { KeyboardEvent, ReactNode } from 'react';
import { useI18n } from '../i18n/provider.js';
import { splitFileExt } from '../lib/truncate-middle.js';
import { FileGlyph } from './file-glyph.js';
import { IconTooltip } from './icon-tooltip.js';
import { AttachmentTrigger } from './ui/attachment.js';
import { Button } from './ui/button.js';

export interface ComposerAttachmentTileProps {
  name: string;
  state: 'ready' | 'uploading' | 'error';
  imageSrc?: string | undefined;
  videoSrc?: string | undefined;
  previewLines?: readonly string[] | undefined;
  previewProse?: boolean;
  errorReason?: string | undefined;
  href?: string | undefined;
  onPreview?: (() => void) | undefined;
  onRemove?: (() => void) | undefined;
  interactive?: boolean;
  compact?: boolean;
  testId?: string | undefined;
}

const PILL_CLS =
  'mt-auto w-fit max-w-full truncate rounded-full px-1.5 text-caption leading-4 font-normal';

const TRIGGER_CLS = 'absolute inset-0 cursor-pointer rounded-(--radius-tile)';

const MEDIA_TRIGGER_CLS =
  'relative block size-full cursor-pointer overflow-hidden rounded-(--radius-tile)';

export function ComposerAttachmentTile({
  name,
  state,
  imageSrc,
  videoSrc,
  previewLines,
  previewProse = false,
  errorReason,
  href,
  onPreview,
  onRemove,
  interactive = false,
  compact = false,
  testId,
}: ComposerAttachmentTileProps) {
  const { t } = useI18n();
  const uploading = state === 'uploading';
  const failed = state === 'error';
  const { stem, ext } = splitFileExt(name);
  const removeOnKey = (event: KeyboardEvent<HTMLElement>) => {
    if (onRemove === undefined) return;
    if (event.key !== 'Delete' && event.key !== 'Backspace') return;
    event.preventDefault();
    onRemove();
  };
  const trigger = (className: string, children: ReactNode = null) =>
    onPreview !== undefined ? (
      <AttachmentTrigger
        aria-label={name}
        title={name}
        className={className}
        onClick={onPreview}
        onKeyDown={removeOnKey}
      >
        {children}
      </AttachmentTrigger>
    ) : href !== undefined ? (
      <AttachmentTrigger
        aria-label={name}
        title={name}
        render={<a href={href} target="_blank" rel="noopener noreferrer" />}
        className={className}
        onKeyDown={removeOnKey}
      >
        {children}
      </AttachmentTrigger>
    ) : null;
  const hasTrigger = onPreview !== undefined || href !== undefined;
  const media =
    imageSrc !== undefined ? (
      <img
        src={imageSrc}
        alt={name}
        decoding="async"
        className={cn('size-full rounded-(--radius-tile) object-cover', uploading && 'opacity-60')}
      />
    ) : videoSrc !== undefined && !uploading && !failed ? (
      <>
        <video
          data-testid="attachment-tile-video"
          src={`${videoSrc}#t=0.1`}
          muted
          playsInline
          preload="metadata"
          aria-hidden
          className="size-full rounded-(--radius-tile) bg-(--surface-tertiary) object-cover"
        >
          <track kind="captions" />
        </video>
        <span
          aria-hidden
          className="pointer-events-none absolute inset-0 m-auto flex size-9 items-center justify-center rounded-full bg-(--lightbox-scrim) text-(--lightbox-ink)"
        >
          <Play className="size-4 fill-current" />
        </span>
      </>
    ) : null;
  const removeLabel = t('移除附件：{name}', { name });
  return (
    <div
      data-testid={testId}
      data-state={state}
      data-slot="attachment-tile"
      title={hasTrigger ? undefined : name}
      className={cn(
        'group/tile relative flex-none rounded-(--radius-tile) bg-background select-none',
        compact ? 'size-16 aspect-square' : 'size-30.5',
        uploading && 'animate-pulse bg-(--surface-tertiary) motion-reduce:animate-none',
        interactive && !uploading && 'hover:bg-(--surface-tertiary)',
      )}
    >
      {media !== null ? (
        (trigger(MEDIA_TRIGGER_CLS, media) ?? media)
      ) : compact ? (
        <div className="flex size-full min-w-0 flex-col items-center justify-center p-1.5">
          {failed ? (
            <span
              title={errorReason ?? t('上传失败')}
              className="flex size-7 items-center justify-center rounded-full bg-(--danger-soft) text-destructive"
            >
              <CircleAlert aria-hidden className="size-4" strokeWidth={1.75} />
              <span className="sr-only">{errorReason ?? t('上传失败')}</span>
            </span>
          ) : (
            <FileGlyph name={name} />
          )}
        </div>
      ) : (
        <div className="flex size-full min-w-0 flex-col">
          <div className="relative flex min-h-0 flex-1 flex-col overflow-hidden px-2.5 pt-2.5">
            {failed ? (
              <span className={cn(PILL_CLS, 'mt-0 bg-(--danger-soft) text-destructive')}>
                {errorReason ?? t('上传失败')}
              </span>
            ) : previewLines !== undefined && previewLines.length > 0 && !uploading ? (
              <div
                data-testid="attachment-tile-preview"
                aria-hidden
                className={cn(
                  'w-[133.333%] min-w-0 origin-top-left scale-75 text-caption leading-4 text-content-secondary mask-b-from-40%',
                  !previewProse && 'font-mono',
                )}
              >
                {previewLines.map((line, index) => (
                  <p key={index} className="m-0 truncate">
                    {line}
                  </p>
                ))}
              </div>
            ) : (
              <span className="m-auto flex">
                <FileGlyph name={name} large />
              </span>
            )}
          </div>
          <div className="flex min-w-0 flex-none items-center gap-1.5 px-2.5 pt-1.5 pb-2.5">
            <FileGlyph name={name} />
            <span
              className={cn(
                'flex min-w-0 flex-1 items-baseline text-caption',
                uploading ? 'text-content-secondary' : 'text-foreground',
              )}
            >
              <span className="min-w-0 truncate">{stem}</span>
              {ext !== '' && <span className="flex-none">{ext}</span>}
            </span>
          </div>
        </div>
      )}
      {uploading && <span className="sr-only">{t('上传中')}</span>}
      {failed &&
        imageSrc !== undefined &&
        (compact ? (
          <span
            title={errorReason ?? t('上传失败')}
            className="absolute bottom-1 left-1 flex size-5 items-center justify-center rounded-full bg-(--danger-soft) text-destructive"
          >
            <CircleAlert aria-hidden className="size-3.5" strokeWidth={1.75} />
            <span className="sr-only">{errorReason ?? t('上传失败')}</span>
          </span>
        ) : (
          <span
            className={`${PILL_CLS} absolute bottom-2.5 left-2.5 bg-(--danger-soft) text-destructive`}
          >
            {errorReason ?? t('上传失败')}
          </span>
        ))}
      <span
        aria-hidden="true"
        className={cn(
          'pointer-events-none absolute inset-0 rounded-(--radius-tile) inset-ring-1',
          failed
            ? 'inset-ring-destructive/55'
            : uploading
              ? 'inset-ring-transparent'
              : 'inset-ring-border',
        )}
      />
      {media === null && trigger(TRIGGER_CLS)}
      {onRemove !== undefined && (
        <IconTooltip
          label={removeLabel}
          trigger={
            <Button
              variant="ghost"
              size="icon-xs"
              data-slot="attachment-remove"
              className={cn(
                'absolute z-20 size-5 rounded-full bg-background text-content-secondary opacity-0 ring-1 ring-border hover:bg-background hover:text-foreground focus-visible:opacity-100 group-focus-within/tile:opacity-100 group-hover/tile:opacity-100 pointer-coarse:opacity-100 dark:hover:bg-background [&_svg:not([class*="size-"])]:size-2.5',
                compact ? '-top-1.5 -right-1.5' : '-top-2 -right-2',
              )}
              onClick={onRemove}
            />
          }
        >
          <X />
        </IconTooltip>
      )}
    </div>
  );
}
