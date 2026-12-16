import { attachmentExtOf, INLINE_IMAGE_EXTS } from '@cairn/shared';
import type { MouseEvent } from 'react';
import { Button } from '../components/ui/button.js';
import { truncateMiddle } from '../lib/truncate-middle.js';

export function attachmentIdFromKey(key: string): string {
  const lastSlash = key.lastIndexOf('/');
  const tail = lastSlash >= 0 ? key.slice(lastSlash + 1) : key;
  const dot = tail.lastIndexOf('.');
  return dot > 0 ? tail.slice(0, dot) : tail;
}

export function attachmentDisplayExt(key: string, name = ''): string {
  return attachmentExtOf(key) || attachmentExtOf(name);
}

export function isImageAttachmentKey(key: string, name = ''): boolean {
  return (INLINE_IMAGE_EXTS as readonly string[]).includes(attachmentDisplayExt(key, name));
}

export const SPEC_CHIP =
  'inline-flex max-w-full items-center rounded-(--radius-tile) border border-(--border) bg-(--muted) px-2 py-1 font-sans font-normal text-ui text-(--text-secondary) no-underline transition-[color,border-color] duration-(--dur-fast) ease-(--ease-standard) hover:border-(--border-strong) hover:text-(--foreground)';
export const SPEC_CHIP_IMAGE =
  'border-none bg-transparent p-0.5 hover:bg-transparent dark:hover:bg-transparent';
export const SPEC_CHIP_IMG = 'block max-h-40 max-w-full rounded-(--radius-mark)';

const CHIP_NAME_MAX = 32;

export const COMPOSER_CHIP_LABEL = 'block min-w-0 max-w-65 truncate';

export function AttachmentChip({
  name,
  attachmentKey,
  onOpen,
}: {
  name: string;
  attachmentKey: string;
  onOpen?: (() => void) | undefined;
}) {
  const href = `/api/attachments/${encodeURIComponent(attachmentIdFromKey(attachmentKey))}`;
  const thumbSrc = `${href}?w=360`;
  const isImage = isImageAttachmentKey(attachmentKey, name);
  if (isImage && onOpen !== undefined) {
    return (
      <Button
        variant="ghost"
        className={`spec-chip spec-chip--image ${SPEC_CHIP} ${SPEC_CHIP_IMAGE} h-auto cursor-pointer rounded-(--radius-tile) whitespace-normal font-normal [&_svg:not([class*='size-'])]:size-auto`}
        title={name}
        nativeButton={false}
        render={<a href={href} />}
        onClick={(event) => {
          event.preventDefault();
          onOpen();
        }}
      >
        <img src={thumbSrc} alt={name} loading="lazy" decoding="async" className={SPEC_CHIP_IMG} />
      </Button>
    );
  }
  if (isImage) {
    return (
      <a
        className={`spec-chip spec-chip--image ${SPEC_CHIP} ${SPEC_CHIP_IMAGE}`}
        href={href}
        target="_blank"
        rel="noopener noreferrer"
        title={name}
      >
        <img src={thumbSrc} alt={name} loading="lazy" decoding="async" className={SPEC_CHIP_IMG} />
      </a>
    );
  }
  return (
    <a
      className={`spec-chip ${SPEC_CHIP}`}
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      title={name}
      {...(onOpen !== undefined
        ? {
            onClick: (event: MouseEvent<HTMLAnchorElement>) => {
              event.preventDefault();
              onOpen();
            },
          }
        : {})}
    >
      {truncateMiddle(name, CHIP_NAME_MAX)}
    </a>
  );
}
