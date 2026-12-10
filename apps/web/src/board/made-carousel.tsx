import { cn } from 'cn';
import {
  ChevronLeft,
  ChevronRight,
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
import {
  type FocusEvent,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { IconTooltip } from '../components/icon-tooltip.js';
import { Button } from '../components/ui/button.js';
import { Skeleton } from '../components/ui/skeleton.js';
import type { TodoRecord } from '../fixtures/records.js';
import { scrollFadeClassName, useScrollFade } from '../hooks/use-scroll-fade.js';
import { useI18n } from '../i18n/provider.js';
import { truncateMiddle } from '../lib/truncate-middle.js';
import {
  PageThumb,
  pageThumbnailHref,
  primaryPage,
  THUMB_MAX_BYTES,
  usePageHtml,
} from './made-files.js';
import { MADE_GROUP_LABEL, type MadeGroupKey, madeGroupOf } from './made-groups.js';

const EMPTY_ICON = {
  document: FileText,
  design: Palette,
  page: Globe,
  slides: Presentation,
  image: FileImage,
  dataset: FileSpreadsheet,
  link: Link2,
  other: File,
} as const;

const CARD_CLS =
  'relative flex h-42 w-full flex-col overflow-hidden rounded-(--radius-card) bg-background px-4 pt-3.5 pb-3 shadow-(--e1-lift) dark:bg-card';

const FILE_LIKE_TITLE = /^\S+\.[a-z0-9]{1,8}$|^\S+\/\S+$/i;

export function formatMadeCardTitle(title: string, maxChars = 36): string {
  if (!FILE_LIKE_TITLE.test(title) || Array.from(title).length <= maxChars) return title;
  return truncateMiddle(title, maxChars);
}

const CAROUSEL_CLS =
  '-mt-px mr-2.5 mb-0 ml-2.5 grid list-none auto-cols-[calc((100cqw-var(--spacing)*19)/2)] grid-flow-col gap-3 overflow-x-auto overscroll-x-contain scroll-px-1.5 px-1.5 pt-0.5 pb-1 snap-x snap-mandatory data-next:mr-10.5 data-prev:ml-10.5 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden';

const BAR = 'rounded-sm bg-border';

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

export function MadeCard({
  todo,
  meta,
  fresh = false,
  onOpen,
}: {
  todo: TodoRecord;
  meta: string;
  fresh?: boolean;
  onOpen: () => void;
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
    todo.previewUrl ?? (image === undefined ? undefined : `/api/attachments/${image.attachmentId}`);
  const slides =
    todo.madeKind === 'slides'
      ? todo.deliverables?.items.find((item) => item.kind === 'slides')
      : undefined;
  const emptyKind = madeGroupOf(todo) ?? 'other';
  const EmptyIcon = EMPTY_ICON[emptyKind];
  const displayTitle = formatMadeCardTitle(todo.title);
  return (
    <li ref={ref} className="flex snap-start">
      <article
        data-testid="made-card"
        data-fresh={fresh ? 'true' : undefined}
        className={cn(
          CARD_CLS,
          'hover:bg-(--menu-hover)',
          fresh && 'inset-ring-1 inset-ring-foreground/20',
        )}
      >
        <Button
          variant="ghost"
          aria-label={todo.title}
          title={todo.title}
          onClick={onOpen}
          className="absolute inset-0 size-full rounded-(--radius-card) p-0 hover:bg-transparent focus-visible:ring-2 focus-visible:ring-(--focus-ring) focus-visible:ring-inset dark:hover:bg-transparent"
        />
        <h4 className="pointer-events-none relative m-0 flex-none text-ui font-medium text-foreground">
          <span className={thumbSrc !== undefined ? 'line-clamp-1' : 'line-clamp-2'}>
            {displayTitle}
          </span>
        </h4>
        <div
          data-testid="made-card-preview"
          className="pointer-events-none relative mt-1.5 min-h-0 flex-1 overflow-hidden"
        >
          {thumbSrc !== undefined ? (
            <PageThumb src={thumbSrc} onFail={() => setThumbFailed(true)} />
          ) : previewSrc !== undefined ? (
            <img
              src={previewSrc}
              alt=""
              loading="lazy"
              className="size-full rounded-(--radius-tile) border border-border object-cover object-top"
            />
          ) : (
            <div
              data-testid="made-card-empty-icon"
              data-kind={emptyKind}
              aria-hidden="true"
              className="flex size-full items-center justify-center text-content-secondary"
            >
              <EmptyIcon className="size-5.5" />
            </div>
          )}
        </div>
        <div className="pointer-events-none relative mt-2 flex h-5 flex-none items-center gap-2">
          {fresh && (
            <span
              aria-hidden="true"
              data-testid="made-card-fresh-dot"
              className="size-1.5 flex-none rounded-full bg-(--running)"
            />
          )}
          {slides !== undefined && (
            <Presentation aria-hidden="true" className="size-4 flex-none text-content-secondary" />
          )}
          <span
            data-testid="made-card-meta"
            className="min-w-0 flex-1 truncate text-ui tabular-nums text-content-secondary"
          >
            {meta}
          </span>
          {todo.visibility === 'private' && (
            <span className="flex flex-none text-content-secondary">
              <Lock aria-hidden="true" className="size-4" />
              <span className="sr-only">{t('仅自己可见')}</span>
            </span>
          )}
        </div>
      </article>
    </li>
  );
}

export function MadeSkeleton() {
  return (
    <div data-testid="made-skeleton" aria-hidden="true" className="pt-7">
      <Skeleton className={`mx-4 mb-2.5 h-3.5 w-14 ${BAR}`} />
      <div className="@container">
        <div className={CAROUSEL_CLS}>
          {[0, 1].map((key) => (
            <div key={key} data-slot="made-skeleton-card" className={CARD_CLS}>
              <Skeleton className={`h-3.5 w-4/5 ${BAR}`} />
              <Skeleton className={`mt-3 h-2.5 w-full ${BAR}`} />
              <Skeleton className={`mt-2 h-2.5 w-2/3 ${BAR}`} />
              <Skeleton className={`mt-auto h-2.5 w-2/5 ${BAR}`} />
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}

const PAGER_GUTTER = 16;
const PAGER_ROOM = 32;
const EDGE_ROOM = 6;

export function MadeCarousel({
  groupKey,
  count,
  children,
}: {
  groupKey: MadeGroupKey;
  count: number;
  children: ReactNode;
}) {
  const { t } = useI18n();
  const ref = useRef<HTMLUListElement | null>(null);
  const [edges, setEdges] = useState({ prev: false, next: false });
  const measure = useCallback(() => {
    const el = ref.current;
    const frame = el?.parentElement;
    if (el == null || frame == null) return;
    const prev = el.scrollLeft > 1;
    const room = frame.clientWidth - (PAGER_GUTTER - EDGE_ROOM) * 2 - (prev ? PAGER_ROOM : 0);
    setEdges({ prev, next: el.scrollLeft + room < el.scrollWidth - 1 });
  }, []);
  useEffect(() => {
    const el = ref.current;
    if (el === null || count === 0) return;
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [measure, count]);
  const pageStep = (el: HTMLUListElement): number | null => {
    const card = el.firstElementChild;
    if (card === null) return null;
    const gap = Number.parseFloat(getComputedStyle(el).columnGap) || 0;
    return 2 * (card.getBoundingClientRect().width + gap);
  };
  const scrollToPage = (el: HTMLUListElement, index: number, step: number) => {
    const reduce = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    el.scrollTo({ left: Math.max(0, index * step), behavior: reduce ? 'auto' : 'smooth' });
  };
  const page = (direction: 1 | -1) => {
    const el = ref.current;
    const step = el === null ? null : pageStep(el);
    if (el === null || step === null) return;
    scrollToPage(el, Math.round(el.scrollLeft / step) + direction, step);
  };
  const followFocus = (event: FocusEvent<HTMLUListElement>) => {
    const el = event.currentTarget;
    const item = event.target.closest('li');
    const step = pageStep(el);
    if (item === null || step === null) return;
    scrollToPage(el, Math.floor([...el.children].indexOf(item) / 2), step);
  };
  const handleKeyDown = (event: KeyboardEvent<HTMLUListElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const stepDir = event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0;
    if (stepDir === 0) return;
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const item = target.closest('li');
    const ul = event.currentTarget;
    if (item === null || item.parentElement !== ul) return;
    const items = [...ul.children];
    const next = items[items.indexOf(item) + stepDir];
    const button = next?.querySelector<HTMLButtonElement>('button');
    if (button == null) return;
    event.preventDefault();
    button.focus();
  };
  useScrollFade(ref, { orientation: 'horizontal' });
  const label = t(MADE_GROUP_LABEL[groupKey]);
  return (
    <div className="@container relative">
      <ul
        ref={ref}
        aria-label={label}
        data-testid="made-carousel"
        data-prev={edges.prev || undefined}
        data-next={edges.next || undefined}
        onScroll={measure}
        onFocus={followFocus}
        onKeyDown={handleKeyDown}
        className={cn(CAROUSEL_CLS, scrollFadeClassName('horizontal'))}
      >
        {children}
      </ul>
      {edges.prev && (
        <IconTooltip
          label={t('上一页')}
          side="bottom"
          trigger={
            <Button
              variant="ghost"
              size="icon-sm"
              tabIndex={-1}
              data-testid="made-carousel-prev"
              onClick={() => page(-1)}
              className="absolute top-1/2 left-2.5 -translate-y-1/2 bg-background text-content-secondary hover:text-foreground"
            />
          }
        >
          <ChevronLeft aria-hidden="true" className="size-5.5" />
        </IconTooltip>
      )}
      {edges.next && (
        <IconTooltip
          label={t('下一页')}
          side="bottom"
          trigger={
            <Button
              variant="ghost"
              size="icon-sm"
              tabIndex={-1}
              data-testid="made-carousel-next"
              onClick={() => page(1)}
              className="absolute top-1/2 right-4 -translate-y-1/2 text-content-secondary hover:text-foreground"
            />
          }
        >
          <ChevronRight aria-hidden="true" className="size-5.5" />
        </IconTooltip>
      )}
    </div>
  );
}
