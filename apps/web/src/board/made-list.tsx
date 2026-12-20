import type { ArtifactListEntry } from '@cairn/shared';
import { cn } from 'cn';
import { File, FileImage, FileVideoCamera, Globe, Palette, Shapes, Workflow } from 'lucide-react';
import { type ReactNode, type RefObject, useEffect, useRef, useState } from 'react';
import { FileTypeIcon, resolveFileTypeIcon } from '../components/file-type-icon.js';
import { Button } from '../components/ui/button.js';
import { Skeleton } from '../components/ui/skeleton.js';
import { truncateMiddle } from '../lib/truncate-middle.js';
import { PageThumb, pageThumbnailHref, THUMB_MAX_BYTES, usePageHtml } from './made-files.js';
import { type MadeKindGroup, madeGroupOf } from './made-groups.js';

const KIND_ICON: Partial<Record<MadeKindGroup, typeof File>> = {
  design: Palette,
  page: Globe,
  diagram: Workflow,
  whiteboard: Shapes,
  image: FileImage,
  video: FileVideoCamera,
};

const TITLE_MAX_CHARS = 30;

// The 40px lead slot every Made row shares, so titles line up whether a row has a thumbnail or an icon.
const LEAD_CLS = 'flex size-10 flex-none items-center justify-center overflow-hidden';

const BAR = 'rounded-(--radius-control) bg-border';

function useSeen(ref: RefObject<Element | null>): boolean {
  const [seen, setSeen] = useState(false);
  useEffect(() => {
    const el = ref.current;
    if (el === null || seen) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setSeen(true);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [ref, seen]);
  return seen;
}

function TypeIcon({ entry }: { entry: ArtifactListEntry }) {
  const kind = madeGroupOf(entry);
  const Icon = KIND_ICON[kind];
  const fileType = Icon === undefined ? resolveFileTypeIcon(entry.fileName) : null;
  if (fileType !== null) {
    return (
      <span
        data-testid="made-row-icon"
        data-kind={kind}
        data-file-type={fileType}
        aria-hidden="true"
      >
        <FileTypeIcon name={fileType} className="size-5" />
      </span>
    );
  }
  const Glyph = Icon ?? File;
  return (
    <span
      data-testid="made-row-icon"
      data-kind={kind}
      aria-hidden="true"
      className="flex text-content-secondary"
    >
      <Glyph className="size-5" />
    </span>
  );
}

export function MadeRow({
  entry,
  meta,
  fresh = false,
  onOpen,
}: {
  entry: ArtifactListEntry;
  meta: string;
  fresh?: boolean;
  onOpen: () => void;
}) {
  const ref = useRef<HTMLLIElement | null>(null);
  const seen = useSeen(ref);
  const page =
    entry.kind === 'page' && entry.sizeBytes <= THUMB_MAX_BYTES ? entry.attachmentId : null;
  const pageHtml = usePageHtml(page, seen).data;
  const [thumbFailed, setThumbFailed] = useState(false);
  const thumbSrc =
    page !== null && pageHtml?.scripted === false && !thumbFailed
      ? pageThumbnailHref(page)
      : undefined;
  const previewSrc =
    entry.kind === 'image'
      ? `/api/attachments/${encodeURIComponent(entry.attachmentId)}?w=360`
      : undefined;
  return (
    <li ref={ref} data-testid="made-row" data-fresh={fresh ? 'true' : undefined} className="flex">
      <Button
        variant="ghost"
        aria-label={entry.fileName}
        title={entry.fileName}
        onClick={onOpen}
        className="h-auto min-h-14 w-full justify-start gap-3 rounded-(--radius-control) px-2 py-2 text-left font-normal whitespace-normal hover:bg-(--menu-hover) dark:hover:bg-(--menu-hover)"
      >
        <span className={LEAD_CLS}>
          {thumbSrc !== undefined ? (
            <PageThumb src={thumbSrc} onFail={() => setThumbFailed(true)} />
          ) : previewSrc !== undefined ? (
            <img
              src={previewSrc}
              alt=""
              loading="lazy"
              decoding="async"
              className="size-full rounded-(--radius-tile) border border-border object-cover object-top"
            />
          ) : (
            <TypeIcon entry={entry} />
          )}
        </span>
        <span className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="flex min-w-0 items-center gap-1.5">
            {fresh && (
              <span
                aria-hidden="true"
                data-testid="made-row-fresh-dot"
                className="size-1.5 flex-none rounded-full bg-(--running)"
              />
            )}
            <span className="min-w-0 truncate text-ui font-medium text-foreground">
              {truncateMiddle(entry.fileName, TITLE_MAX_CHARS)}
            </span>
          </span>
          <span className="flex min-w-0 items-start gap-1.5 text-ui text-content-secondary">
            <span data-testid="made-row-meta" className="min-w-0 tabular-nums wrap-anywhere">
              {meta}
            </span>
          </span>
        </span>
      </Button>
    </li>
  );
}

// One kind group: its rows in one card (V20).
export function MadeList({ children }: { children: ReactNode }) {
  return (
    <ul
      data-testid="made-list"
      className="mx-2.5 my-0 flex list-none flex-col gap-0.5 rounded-(--radius-card) bg-group p-1"
    >
      {children}
    </ul>
  );
}

export function MadeSkeleton() {
  return (
    <div data-testid="made-skeleton" aria-hidden="true" className="pt-7">
      <Skeleton className={`mx-4 mb-2.5 h-3.5 w-14 ${BAR}`} />
      <div className="mx-2.5 flex flex-col gap-0.5 rounded-(--radius-card) bg-group p-1">
        {[0, 1, 2].map((key) => (
          <div
            key={key}
            data-slot="made-skeleton-row"
            className="flex items-center gap-3 px-2 py-2"
          >
            <Skeleton className={cn('size-10 flex-none', BAR)} />
            <div className="flex min-w-0 flex-1 flex-col gap-2">
              <Skeleton className={`h-3 w-3/5 ${BAR}`} />
              <Skeleton className={`h-2.5 w-2/5 ${BAR}`} />
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
