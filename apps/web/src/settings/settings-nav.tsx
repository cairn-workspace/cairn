import { cn } from 'cn';
import { ChevronLeft, ChevronRight } from 'lucide-react';
import {
  type ComponentType,
  Fragment,
  type ReactNode,
  type SVGProps,
  useEffect,
  useRef,
  useState,
} from 'react';
import { Link, type To } from 'react-router';
import { IconTooltip } from '../components/icon-tooltip.js';
import { SIDEBAR_ICON, SIDEBAR_ROW_CURRENT } from '../components/shell/sidebar-project.js';
import { Button } from '../components/ui/button.js';
import { useI18n } from '../i18n/provider.js';

export interface SettingsNavItem {
  id: string;
  label: string;
  Icon: ComponentType<SVGProps<SVGSVGElement>>;
  note?: string;
}

export interface SettingsNavGroup {
  heading: string | null;
  items: SettingsNavItem[];
}

// A settings nav row is the sidebar's row (Rex 03/04): a 32px capsule on a 34px pitch inside an 8px gutter, its icon in
// a 20px neutral tile at x 20 and its label at x 48. Labels rest in ink, as in Rex's Settings window; hover is the flat
// 8% fill, the current section the selection capsule, and the press comes from the shared row rules in styles/app.css.
const SETTINGS_NAV_ROW =
  'flex h-(--row-h) flex-none items-center gap-2 rounded-full pr-2 pl-3 text-ui no-underline outline-none pointer-coarse:h-11';

export function SettingsNav({
  groups,
  current,
  hrefFor,
  search,
  onPrefetch,
  footer,
}: {
  groups: SettingsNavGroup[];
  current: string | null;
  hrefFor: (id: string) => To;
  search: ReactNode;
  onPrefetch?: (id: string) => void;
  footer?: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <nav aria-label={t('设置分区')} className="flex h-full min-h-0 flex-col">
      {search != null && (
        <div className="flex h-12 flex-none items-center px-2">
          <div className="w-full">{search}</div>
        </div>
      )}
      <div className="flex min-h-0 flex-auto flex-col overflow-y-auto px-2 pt-1 pb-3">
        {groups.map((group, index) => (
          <Fragment key={group.heading ?? group.items[0]?.id}>
            <div className="flex flex-col gap-0.5">
              {group.heading !== null && (
                <span
                  data-slot="settings-nav-heading"
                  className={cn(
                    'px-3 pb-1 text-caption font-medium text-content-secondary',
                    index > 0 ? 'pt-4' : 'pt-0.5',
                  )}
                >
                  {group.heading}
                </span>
              )}
              {group.items.map((item) => (
                <Link
                  key={item.id}
                  to={hrefFor(item.id)}
                  replace
                  data-settings-section={item.id}
                  title={item.note}
                  aria-description={item.note}
                  aria-current={current === item.id ? 'page' : undefined}
                  onPointerEnter={() => onPrefetch?.(item.id)}
                  onFocus={() => onPrefetch?.(item.id)}
                  data-slot="settings-nav-row"
                  className={cn(
                    SETTINGS_NAV_ROW,
                    current === item.id ? SIDEBAR_ROW_CURRENT : 'text-foreground',
                  )}
                >
                  <span
                    data-slot="settings-nav-icon"
                    className={cn(SIDEBAR_ICON, "[&_svg:not([class*='size-'])]:size-4")}
                  >
                    <item.Icon aria-hidden strokeWidth={1.75} />
                  </span>
                  <span className="min-w-0 flex-auto truncate">{item.label}</span>
                </Link>
              ))}
            </div>
          </Fragment>
        ))}
      </div>
      {footer != null && (
        <div data-testid="settings-version-footer" className="flex-none px-5 py-3 empty:hidden">
          {footer}
        </div>
      )}
    </nav>
  );
}

export function SettingsTabStrip({
  groups,
  current,
  hrefFor,
  onPrefetch,
}: {
  groups: SettingsNavGroup[];
  current: string | null;
  hrefFor: (id: string) => To;
  onPrefetch?: (id: string) => void;
}) {
  const { t } = useI18n();
  const scroller = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ start: false, end: false });
  const items = groups.flatMap((group) => group.items);
  const measure = () => {
    const el = scroller.current;
    if (el === null) return;
    const start = el.scrollLeft > 1;
    const end = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    setEdges((prev) => (prev.start === start && prev.end === end ? prev : { start, end }));
  };
  const ensureTabVisible = (target: HTMLElement) => {
    const el = scroller.current;
    if (el === null) return;
    const pad = 4;
    const tr = target.getBoundingClientRect();
    const sr = el.getBoundingClientRect();
    if (tr.left < sr.left + pad) {
      el.scrollLeft -= sr.left + pad - tr.left;
    } else if (tr.right > sr.right - pad) {
      el.scrollLeft += tr.right - (sr.right - pad);
    }
    measure();
  };
  useEffect(() => {
    const el = scroller.current;
    if (el === null) return;
    const scrollCurrentIntoView = () => {
      const active = el.querySelector('[aria-current="page"]');
      if (active === null) return;
      const item = active.getBoundingClientRect();
      const box = el.getBoundingClientRect();
      if (item.left < box.left || item.right > box.right) {
        active.scrollIntoView({ inline: 'center', block: 'nearest' });
      }
    };
    scrollCurrentIntoView();
    measure();
    const observer = new ResizeObserver(() => {
      const focused = document.activeElement;
      if (focused instanceof HTMLElement && el.contains(focused)) {
        ensureTabVisible(focused);
      } else {
        scrollCurrentIntoView();
        measure();
      }
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [current]);
  const scrollBy = (direction: 1 | -1) => {
    const el = scroller.current;
    el?.scrollBy({ left: direction * el.clientWidth * 0.7, behavior: 'smooth' });
  };
  return (
    <nav
      aria-label={t('设置分区')}
      className="relative flex min-h-11 flex-none items-center gap-1 px-4"
    >
      {edges.start && (
        <IconTooltip
          label={t('向左滚动')}
          trigger={
            <Button
              variant="ghost"
              size="icon-sm"
              className="-ml-2 flex-none pointer-coarse:size-11"
              onClick={() => scrollBy(-1)}
            />
          }
        >
          <ChevronLeft />
        </IconTooltip>
      )}
      <div
        ref={scroller}
        data-testid="settings-tabs"
        onScroll={measure}
        className={cn(
          '-m-1 flex min-w-0 flex-auto items-center gap-1 overflow-x-auto scroll-px-1 p-1 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden',
          edges.start && 'mask-l-from-90%',
          edges.end && 'mask-r-from-90%',
        )}
      >
        {items.map((item) => (
          <Link
            key={item.id}
            to={hrefFor(item.id)}
            replace
            data-settings-section={item.id}
            title={item.note}
            aria-description={item.note}
            aria-current={current === item.id ? 'page' : undefined}
            onPointerEnter={() => onPrefetch?.(item.id)}
            onFocus={(event) => {
              onPrefetch?.(item.id);
              ensureTabVisible(event.currentTarget);
            }}
            data-slot="settings-nav-row"
            className={cn(
              'flex min-h-11 flex-none items-center gap-1.5 rounded-full px-3.5 text-ui whitespace-nowrap no-underline outline-none',
              current === item.id ? SIDEBAR_ROW_CURRENT : 'text-foreground',
            )}
          >
            {item.label}
          </Link>
        ))}
      </div>
      {edges.end && (
        <IconTooltip
          label={t('向右滚动')}
          trigger={
            <Button
              variant="ghost"
              size="icon-sm"
              className="-mr-2 flex-none pointer-coarse:size-11"
              onClick={() => scrollBy(1)}
            />
          }
        >
          <ChevronRight />
        </IconTooltip>
      )}
    </nav>
  );
}
