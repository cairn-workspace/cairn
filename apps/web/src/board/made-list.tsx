import { cn } from 'cn';
import {
  File,
  FileImage,
  FileSpreadsheet,
  FileText,
  Globe,
  Link2,
  Lock,
  Palette,
  Presentation,
} from 'lucide-react';
import { type ReactNode, type RefObject, useEffect, useRef, useState } from 'react';
import { FileTypeIcon, resolveFileTypeIcon } from '../components/file-type-icon.js';
import { Button } from '../components/ui/button.js';
import { Skeleton } from '../components/ui/skeleton.js';
import type { TodoRecord } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';
import { truncateMiddle } from '../lib/truncate-middle.js';
import {
  PageThumb,
  pageThumbnailHref,
  primaryPage,
  THUMB_MAX_BYTES,
  usePageHtml,
} from './made-files.js';
import { madeGroupOf } from './made-groups.js';

const KIND_ICON = {
  document: FileText,
  design: Palette,
  page: Globe,
  slides: Presentation,
  image: FileImage,
  dataset: FileSpreadsheet,
  link: Link2,
  other: File,
} as const;

const FILE_LIKE_TITLE = /^\S+\.[a-z0-9]{1,8}$|^\S+\/\S+$/i;

export function formatMadeTitle(title: string, maxChars = 36): string {
  if (!FILE_LIKE_TITLE.test(title) || Array.from(title).length <= maxChars) return title;
  return truncateMiddle(title, maxChars);
}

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

function TypeIcon({ todo }: { todo: TodoRecord }) {
  const kind = madeGroupOf(todo) ?? 'other';
  const named = todo.deliverables?.items[0]?.name ?? todo.title;
  const fileType = resolveFileTypeIcon(named);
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
  const Icon = KIND_ICON[kind];
  return (
    <span
      data-testid="made-row-icon"
      data-kind={kind}
      aria-hidden="true"
      className="flex text-content-secondary"
    >
      <Icon className="size-5" />
    </span>
  );
}

export function MadeRow({
  todo,
  meta,
  fresh = false,
  onOpen,
  onIntent,
}: {
  todo: TodoRecord;
  meta: string;
  fresh?: boolean;
  onOpen: () => void;
  onIntent?: (() => void) | undefined;
}) {
  const { t } = useI18n();
  const ref = useRef<HTMLLIElement | null>(null);
  const seen = useSeen(ref);
  const candidate = todo.madeKind === 'page' ? primaryPage(todo.deliverables) : undefined;
  const page =
    candidate !== undefined && candidate.sizeBytes <= THUMB_MAX_BYTES ? candidate : undefined;
  const pageHtml = usePageHtml(page, seen).data;
  const [thumbFailed, setThumbFailed] = useState(false);
  const thumbSrc =
    page !== undefined && pageHtml?.scripted === false && !thumbFailed
      ? pageThumbnailHref(page.attachmentId)
      : undefined;
  const image =
    todo.madeKind === 'image'
      ? todo.deliverables?.items.find((item) => item.kind === 'image')
      : undefined;
  const previewSrc =
    todo.previewUrl ??
    (image === undefined ? undefined : `/api/attachments/${image.attachmentId}?w=360`);
  return (
    <li ref={ref} data-testid="made-row" data-fresh={fresh ? 'true' : undefined} className="flex">
      <Button
        variant="ghost"
        aria-label={todo.title}
        title={todo.title}
        onPointerEnter={onIntent}
        onFocus={onIntent}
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
            <TypeIcon todo={todo} />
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
              {formatMadeTitle(todo.title)}
            </span>
          </span>
          <span className="flex min-w-0 items-start gap-1.5 text-ui text-content-secondary">
            <span data-testid="made-row-meta" className="min-w-0 tabular-nums wrap-anywhere">
              {meta}
            </span>
            {todo.visibility === 'private' && (
              <span className="flex h-5 flex-none items-center">
                <Lock aria-hidden="true" className="size-3.5" />
                <span className="sr-only">{t('仅自己可见')}</span>
              </span>
            )}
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
