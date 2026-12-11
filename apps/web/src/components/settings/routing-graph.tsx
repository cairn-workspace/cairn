import { cn } from 'cn';
import { ChevronRight, TriangleAlert } from 'lucide-react';
import {
  type ComponentType,
  Fragment,
  type ReactNode,
  type SVGProps,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { Link, type To } from 'react-router';
import { useI18n } from '../../i18n/provider.js';
import { SETTINGS_SECTION_TITLE_CLS } from '../settings-list.js';

export interface RoutingSource {
  id: string;
  name: string;
  tag?: string;
  target?: string;
  broken?: boolean;
  /** Where a broken rule gets fixed: its notice, its provider or its project. */
  fix?: To;
  lead?: ReactNode;
}

export interface RoutingSourceGroup {
  label: string;
  nodes: RoutingSource[];
}

export interface RoutingTarget {
  id: string;
  name: string;
  Mark?: ComponentType<SVGProps<SVGSVGElement>>;
  unavailable?: boolean;
}

interface Wire {
  from: string;
  to: string;
  d: string;
  broken: boolean;
}

const sourceKey = (group: string, id: string) => `${group}/${id}`;

export function RoutingGraph({
  groups,
  targets,
}: {
  groups: RoutingSourceGroup[];
  targets: RoutingTarget[];
}) {
  const { t } = useI18n();
  const boxRef = useRef<HTMLDivElement>(null);
  const [wires, setWires] = useState<Wire[]>([]);
  const [hot, setHot] = useState<string | null>(null);

  useLayoutEffect(() => {
    const box = boxRef.current;
    if (box == null) return;
    const draw = () => {
      const origin = box.getBoundingClientRect();
      const ends: { key: string; target: string; broken: boolean; a: DOMRect; b: DOMRect }[] = [];
      for (const group of groups) {
        for (const node of group.nodes) {
          if (node.target == null) continue;
          const key = sourceKey(group.label, node.id);
          const from = box.querySelector(`[data-wire-out="${CSS.escape(key)}"]`);
          const to = box.querySelector(`[data-wire-in="${CSS.escape(node.target)}"]`);
          if (from == null || to == null) continue;
          ends.push({
            key,
            target: node.target,
            broken: node.broken === true,
            a: from.getBoundingClientRect(),
            b: to.getBoundingClientRect(),
          });
        }
      }
      const next = ends.map(({ key, target, broken, a, b }) => {
        const siblings = ends
          .filter((end) => end.target === target)
          .sort((p, q) => p.a.top - q.a.top);
        const slot = siblings.findIndex((end) => end.key === key);
        const spread = siblings.length > 1 ? (slot / (siblings.length - 1) - 0.5) * 0.6 : 0;
        const x1 = a.right - origin.left;
        const y1 = a.top + a.height / 2 - origin.top;
        const x2 = b.left - origin.left;
        const y2 = b.top + b.height * (0.5 + spread) - origin.top;
        const mid = (x1 + x2) / 2;
        return {
          from: key,
          to: target,
          d: `M${x1} ${y1} C${mid} ${y1} ${mid} ${y2} ${x2} ${y2}`,
          broken,
        };
      });
      setWires(next);
    };
    draw();
    const observer = new ResizeObserver(draw);
    observer.observe(box);
    return () => observer.disconnect();
  }, [groups, targets]);

  const rank = new Map<string, number[]>();
  groups
    .flatMap((group) => group.nodes)
    .forEach((node, index) => {
      if (node.target != null) rank.set(node.target, [...(rank.get(node.target) ?? []), index]);
    });
  const place = (id: string) => {
    const at = rank.get(id);
    return at == null ? Number.MAX_VALUE : at.reduce((sum, i) => sum + i, 0) / at.length;
  };
  const column = [...targets].sort((a, b) => place(a.id) - place(b.id));

  const lit = (wire: Wire) => hot !== null && (wire.from === hot || wire.to === hot);
  const hotNodes = new Set(
    hot === null ? [] : wires.filter(lit).flatMap((wire) => [wire.from, wire.to]),
  );

  return (
    <div
      ref={boxRef}
      data-slot="routing-graph"
      onPointerLeave={() => setHot(null)}
      className="relative grid grid-cols-[minmax(0,19rem)_minmax(1.5rem,1fr)_minmax(0,16rem)] py-1 max-sm:grid-cols-[minmax(0,7.5rem)_minmax(4rem,1fr)_minmax(0,8.5rem)]"
    >
      <svg aria-hidden className="pointer-events-none absolute inset-0 size-full overflow-visible">
        {wires.map((wire) => (
          <path
            key={`${wire.from}>${wire.to}`}
            data-wire={wire.from}
            data-broken={wire.broken ? '' : undefined}
            d={wire.d}
            fill="none"
            strokeWidth={1.75}
            strokeDasharray={wire.broken ? '4 4' : undefined}
            className="transition-opacity duration-(--dur-fast)"
            style={{
              stroke: wire.broken
                ? 'var(--destructive)'
                : lit(wire)
                  ? 'var(--foreground)'
                  : 'var(--text-faint)',
              opacity: hot === null || lit(wire) ? 1 : 0.2,
            }}
          />
        ))}
      </svg>
      <div className="col-start-1 flex flex-col gap-4 max-sm:gap-3">
        {groups.map((group) => (
          <div key={group.label} className="flex flex-col gap-1.5">
            <div
              className={cn(
                SETTINGS_SECTION_TITLE_CLS,
                'relative px-0.5 text-balance max-sm:whitespace-nowrap',
              )}
            >
              {group.label}
            </div>
            <div className="overflow-hidden rounded-(--radius-control) bg-group">
              {group.nodes.map((node) => {
                const key = sourceKey(group.label, node.id);
                return (
                  <Fragment key={node.id}>
                    <div
                      data-slot="routing-node"
                      data-routing-source={node.id}
                      data-broken={node.broken === true ? '' : undefined}
                      data-wire-out={key}
                      onPointerEnter={() => setHot(key)}
                      className={cn(
                        'flex h-8 items-center gap-2 px-2.5 text-ui text-foreground max-sm:h-7 max-sm:px-1.5 max-sm:text-caption',
                        hotNodes.has(key) && 'bg-sidebar-hover',
                      )}
                    >
                      {node.broken === true ? (
                        <TriangleAlert
                          role="img"
                          aria-label={t('不可用')}
                          className="size-4 flex-none text-destructive"
                        />
                      ) : (
                        node.lead
                      )}
                      <span className="min-w-0 max-w-44 shrink-0 truncate max-sm:max-w-none max-sm:shrink">
                        {node.name}
                      </span>
                      {node.broken === true && node.fix !== undefined ? (
                        <Link
                          to={node.fix}
                          className="ml-auto flex flex-none items-center gap-0.5 rounded-(--radius-control) text-caption text-content-secondary no-underline hover:text-foreground"
                        >
                          {t('修复')}
                          <ChevronRight aria-hidden className="size-3.5" />
                        </Link>
                      ) : (
                        node.tag != null && (
                          <span className="ml-auto min-w-0 truncate text-caption text-content-secondary max-sm:hidden">
                            {node.tag}
                          </span>
                        )
                      )}
                    </div>
                  </Fragment>
                );
              })}
            </div>
          </div>
        ))}
      </div>
      <div className="col-start-3 flex flex-col justify-center gap-1.5">
        <div className={cn(SETTINGS_SECTION_TITLE_CLS, 'px-0.5')}>{t('服务商')}</div>
        <div className="overflow-hidden rounded-(--radius-control) bg-group">
          {column.map((target) => (
            <div
              key={target.id}
              data-slot="routing-node"
              data-routing-target={target.id}
              data-unavailable={target.unavailable === true ? '' : undefined}
              data-wire-in={target.id}
              onPointerEnter={() => setHot(target.id)}
              className={cn(
                'flex h-8 items-center gap-2 px-2.5 text-ui whitespace-nowrap max-sm:gap-1.5 max-sm:px-2 max-sm:text-caption',
                target.unavailable === true ? 'text-content-secondary' : 'text-foreground',
                hotNodes.has(target.id) && 'bg-sidebar-hover',
              )}
            >
              {target.Mark != null && (
                <target.Mark
                  aria-hidden
                  className={cn(
                    'size-4 flex-none',
                    target.unavailable === true && 'opacity-50 grayscale',
                  )}
                />
              )}
              <span className="min-w-0 truncate">{target.name}</span>
              {target.unavailable === true && (
                <span className="ml-auto flex-none text-caption max-sm:sr-only">{t('不可用')}</span>
              )}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
