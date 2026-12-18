import { useCallback, useRef } from 'react';
import { MediaGalleryScope, MediaItemScope } from '../board/artifact/media-gallery.js';
import { mediaKindOf } from '../board/file-pane.js';
import { FileTile } from '../board/file-tile.js';
import { ComposerAttachmentTile } from '../components/composer-attachment-tile.js';
import type { ComposerFileSeed } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';
import type { StripSlot } from './attachment-order.js';
import type { PendingAttachment } from './attachment-paste.js';

export function ComposerAttachments({
  slots,
  previews,
  onRemove,
  onDismissPending,
  seeded = [],
  onDismissSeeded,
}: {
  slots: StripSlot<PendingAttachment>[];
  previews: Record<string, string>;
  onRemove: (index: number) => void;
  onDismissPending?: (uid: string) => void;
  seeded?: ComposerFileSeed[];
  onDismissSeeded?: (index: number) => void;
}) {
  const { t } = useI18n();
  const stripRef = useRef<HTMLDivElement | null>(null);
  const slotsRef = useRef(slots);
  slotsRef.current = slots;
  const getComposerMedia = useCallback(
    () =>
      slotsRef.current.flatMap((slot) =>
        slot.kind === 'settled' && mediaKindOf(slot.token) !== null
          ? [{ ...slot.token, scopeId: String(slot.index) }]
          : [],
      ),
    [],
  );
  const thenFocusInput = (remove: () => void) => () => {
    const host = stripRef.current?.parentElement ?? null;
    remove();
    requestAnimationFrame(() => host?.querySelector<HTMLElement>('[data-compose-target]')?.focus());
  };
  if (slots.length === 0 && seeded.length === 0) return null;
  return (
    <div
      ref={stripRef}
      data-testid="composer-attachments"
      className="flex max-h-64 flex-wrap gap-2 overflow-y-auto pt-2 pr-2 pb-2.5"
      role="status"
      aria-label={t('附件')}
    >
      <MediaGalleryScope mode="replace" getItems={getComposerMedia}>
        {seeded.map((entry, index) => (
          <ComposerAttachmentTile
            key={`seed-${entry.name}`}
            {...(entry.state === 'ready' ? {} : { testId: 'attachment-pending' })}
            name={entry.name}
            state={entry.state}
            {...(entry.errorReason !== undefined ? { errorReason: entry.errorReason } : {})}
            {...(entry.state !== 'uploading' && onDismissSeeded !== undefined
              ? { onRemove: thenFocusInput(() => onDismissSeeded(index)) }
              : {})}
          />
        ))}
        {slots.map((slot) =>
          slot.kind === 'pending' ? (
            <ComposerAttachmentTile
              key={slot.entry.uid}
              testId="attachment-pending"
              name={slot.entry.name}
              state={slot.entry.failed ? 'error' : 'uploading'}
              {...(slot.entry.errorReason !== undefined
                ? { errorReason: slot.entry.errorReason }
                : {})}
              {...(slot.entry.url !== null ? { imageSrc: slot.entry.url } : {})}
              {...(slot.entry.failed && onDismissPending !== undefined
                ? { onRemove: thenFocusInput(() => onDismissPending(slot.entry.uid)) }
                : {})}
            />
          ) : (
            <MediaItemScope key={`${slot.line}#${slot.index}`} scopeId={String(slot.index)}>
              <FileTile
                file={slot.token}
                {...(previews[slot.line] !== undefined ? { previewSrc: previews[slot.line] } : {})}
                onRemove={thenFocusInput(() => onRemove(slot.index))}
              />
            </MediaItemScope>
          ),
        )}
      </MediaGalleryScope>
    </div>
  );
}
