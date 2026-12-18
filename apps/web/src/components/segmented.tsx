import { cn } from 'cn';
import {
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from 'react';
import { computePillStretchTransform, prefersReducedMotion } from './continuity-motion.js';
import { IconTooltip } from './icon-tooltip.js';
import { Button } from './ui/button.js';
import { Tabs, TabsIndicator, TabsList, TabsTrigger } from './ui/tabs.js';

interface SegmentedOptionBase<T extends string> {
  value: T;
  disabled?: boolean;
  testId?: string;
  data?: Record<`data-${string}`, string>;
}

export type SegmentedOption<T extends string> = SegmentedOptionBase<T> &
  (
    | { label: string; icon?: ReactNode; ariaLabel?: undefined }
    | { label?: undefined; icon: ReactNode; ariaLabel: string }
  );

interface SegmentedProps<T extends string> {
  value: T;
  options: readonly SegmentedOption<T>[];
  onChange: (next: T) => void;
  className?: string;
  optionHandle?: string;
}

// The track is 32px on every pointer, so it sits in a header with the same inset on a phone as on a desktop. A coarse
// pointer gets its 44px target from each option's before: box, centred on the option (A8), not from a taller pill
// (before:, because a tab trigger's after: is its line-variant underline).
const TRACK_CLS =
  'inline-flex h-8 w-fit items-center justify-center gap-0.5 rounded-full bg-tonal p-0.5 text-foreground group-data-horizontal/tabs:h-8';

const OPTION_HIT_CLS =
  'pointer-coarse:before:absolute pointer-coarse:before:top-1/2 pointer-coarse:before:left-1/2 pointer-coarse:before:size-full pointer-coarse:before:min-h-11 pointer-coarse:before:min-w-11 pointer-coarse:before:-translate-x-1/2 pointer-coarse:before:-translate-y-1/2';

const OPTION_CLS =
  "relative inline-flex h-7 flex-none items-center justify-center gap-1.5 rounded-full border-0 px-3 py-0 text-ui font-normal whitespace-nowrap text-foreground dark:text-foreground disabled:pointer-events-none disabled:opacity-50 aria-disabled:pointer-events-none aria-disabled:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4";

const QUIET_TRACK_CLS =
  'inline-flex h-7 w-fit items-center gap-1 bg-transparent p-0 text-foreground group-data-horizontal/tabs:h-7';

const QUIET_OPTION_CLS = `${OPTION_HIT_CLS} rounded-full px-3 text-ui data-active:bg-(--select-fill) data-active:shadow-(--select-edge) dark:data-active:border-transparent dark:data-active:bg-(--select-fill) group-data-[variant=default]/tabs-list:data-active:shadow-(--select-edge)`;

const OPTION_ICON_CLS = 'w-7 px-0 pointer-coarse:w-11';

const RADIO_BUTTON_NEUTRAL_CLS = 'hover:bg-transparent dark:hover:bg-transparent';

const OPTION_SELECTED_CLS = 'data-active:font-medium';

const OPTION_SELECTED_FACE_CLS =
  'data-active:bg-(--select-fill) data-active:shadow-(--select-edge) dark:data-active:bg-(--select-fill) group-data-[variant=default]/tabs-list:data-active:shadow-(--select-edge)';

const OPTION_UNDER_PILL_CLS =
  'z-[1] data-active:bg-transparent data-active:shadow-none dark:data-active:bg-transparent group-data-[variant=default]/tabs-list:data-active:shadow-none';

const PILL_BASE_CLS =
  'pointer-events-none absolute top-0 left-0 z-0 h-(--active-tab-height) w-(--active-tab-width) [transform:translate3d(var(--active-tab-left),var(--active-tab-top),0)] rounded-full';

const PILL_TRANSITION_CLS =
  'transition-[transform,width,height] duration-(--dur-overlay) ease-(--ease-out-strong)';

const RADIO_PILL_CLS =
  'pointer-events-none absolute top-0 left-0 z-0 rounded-full transition-[transform,width] duration-(--dur-overlay) ease-(--ease-out-strong)';

const PILL_SURFACE_CLS =
  'block size-full rounded-[inherit] bg-(--select-fill) shadow-(--select-edge)';

function optionClass(option: SegmentedOption<string>) {
  return cn(
    OPTION_CLS,
    OPTION_HIT_CLS,
    option.label === undefined && OPTION_ICON_CLS,
    OPTION_SELECTED_CLS,
  );
}

export function segmentedOptionsSignature<T extends string>(
  options: readonly SegmentedOption<T>[],
): string {
  return options
    .map(
      (option) =>
        `${option.value}\u0000${option.label ?? option.ariaLabel ?? ''}\u0000${option.disabled === true ? '1' : '0'}`,
    )
    .join('\u0001');
}

function OptionContent({ option }: { option: SegmentedOption<string> }) {
  return (
    <>
      {option.icon}
      {option.label}
    </>
  );
}

export function SegmentedTabs<T extends string>({
  value,
  options,
  onChange,
  label,
  className,
  optionHandle,
  quiet = false,
  slide = !quiet,
  onPick,
}: SegmentedProps<T> & {
  label?: string;
  slide?: boolean;
  quiet?: boolean;
  onPick?: (picked: T) => void;
}) {
  const sliding = slide && !quiet;
  const fullWidth = className?.split(/\s+/).includes('w-full') === true;
  const indicatorRef = useRef<HTMLSpanElement | null>(null);
  const stretchRef = useRef<HTMLSpanElement | null>(null);
  const prevSelectionRef = useRef<{ index: number; width: number } | null>(null);
  const [pillReady, setPillReady] = useState(false);
  useEffect(() => {
    if (!sliding) {
      setPillReady(false);
      return;
    }
    const frame = window.requestAnimationFrame(() => setPillReady(true));
    return () => window.cancelAnimationFrame(frame);
  }, [sliding]);
  const activeIndex = options.findIndex((option) => option.value === value);
  const optionsSignature = segmentedOptionsSignature(options);
  useLayoutEffect(() => {
    const el = indicatorRef.current;
    const stretchEl = stretchRef.current;
    if (!sliding || el === null || stretchEl === null || optionsSignature === '') return;
    const width = el.offsetWidth;
    const prev = prevSelectionRef.current;
    if (
      prev !== null &&
      activeIndex >= 0 &&
      prev.index >= 0 &&
      prev.index !== activeIndex &&
      !prefersReducedMotion() &&
      typeof stretchEl.animate === 'function'
    ) {
      const approxStep = Math.max(width, prev.width, 56);
      const travel = Math.abs(activeIndex - prev.index) * approxStep;
      stretchEl.animate(computePillStretchTransform(0, travel, prev.width, width || approxStep), {
        duration: 220,
        easing: 'cubic-bezier(0.16, 1, 0.3, 1)',
      });
    }
    prevSelectionRef.current = { index: activeIndex, width };
  }, [value, activeIndex, sliding, optionsSignature]);
  return (
    <Tabs className="contents" value={value} onValueChange={(next: unknown) => onChange(next as T)}>
      <TabsList
        aria-label={label}
        data-segmented="track"
        className={cn(quiet ? QUIET_TRACK_CLS : TRACK_CLS, sliding && 'relative', className)}
      >
        {sliding && (
          <TabsIndicator
            ref={indicatorRef}
            data-segmented="indicator"
            className={cn(PILL_BASE_CLS, pillReady && PILL_TRANSITION_CLS)}
          >
            <span ref={stretchRef} aria-hidden="true" className={PILL_SURFACE_CLS} />
          </TabsIndicator>
        )}
        {options.map((option) => (
          <TabsTrigger
            key={option.value}
            value={option.value}
            disabled={option.disabled === true}
            aria-label={option.ariaLabel}
            data-testid={option.testId}
            data-segmented="option"
            onClick={onPick === undefined ? undefined : () => onPick(option.value)}
            {...option.data}
            className={cn(
              optionClass(option),
              fullWidth && 'flex-1',
              quiet ? QUIET_OPTION_CLS : sliding ? OPTION_UNDER_PILL_CLS : OPTION_SELECTED_FACE_CLS,
              optionHandle,
            )}
          >
            <OptionContent option={option} />
          </TabsTrigger>
        ))}
      </TabsList>
    </Tabs>
  );
}

export function SegmentedRadio<T extends string>({
  value,
  options,
  onChange,
  label,
  className,
  optionHandle,
}: SegmentedProps<T> & {
  label: string;
}) {
  const fullWidth = className?.split(/\s+/).includes('w-full') === true;
  const trackRef = useRef<HTMLDivElement>(null);
  const stretchRef = useRef<HTMLSpanElement>(null);
  const prevPillRef = useRef<{ left: number; width: number } | null>(null);
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const mounted = useRef(false);
  const [pill, setPill] = useState<{
    left: number;
    top: number;
    width: number;
    height: number;
    animate: boolean;
  } | null>(null);
  // A track that wraps to a second row is no longer a single-line control, so it leaves the pill for the 8px control
  // corner with 6px options inside its 2px pad, concentric (V33).
  const [wrapped, setWrapped] = useState(false);
  const enabled = options.flatMap((option, index) => (option.disabled === true ? [] : [index]));
  const checkedIndex = options.findIndex((option) => option.value === value);
  const tabStop = checkedIndex >= 0 ? checkedIndex : (enabled[0] ?? -1);
  const optionsSignature = segmentedOptionsSignature(options);
  const measure = useCallback(
    (animate: boolean) => {
      const tops = refs.current.flatMap((el) => (el == null ? [] : [el.offsetTop]));
      setWrapped(tops.some((top) => top !== tops[0]));
      const target = checkedIndex >= 0 ? refs.current[checkedIndex] : null;
      if (target == null || target.offsetWidth === 0 || target.offsetHeight === 0) {
        setPill(null);
        return;
      }
      const next = {
        left: target.offsetLeft,
        top: target.offsetTop,
        width: target.offsetWidth,
        height: target.offsetHeight,
        animate,
      };
      setPill((prev) =>
        prev !== null &&
        prev.left === next.left &&
        prev.top === next.top &&
        prev.width === next.width &&
        prev.height === next.height
          ? prev
          : next,
      );
    },
    [checkedIndex],
  );
  useLayoutEffect(() => {
    refs.current.length = options.length;
    if (optionsSignature === '') {
      setWrapped(false);
      setPill(null);
      mounted.current = true;
      return;
    }
    measure(mounted.current);
    mounted.current = true;
  }, [measure, optionsSignature, options.length]);
  useLayoutEffect(() => {
    const track = trackRef.current;
    if (track == null) return;
    const observer = new ResizeObserver(() => measure(false));
    observer.observe(track);
    return () => observer.disconnect();
  }, [measure]);
  useLayoutEffect(() => {
    const stretchEl = stretchRef.current;
    if (pill === null || stretchEl === null) {
      prevPillRef.current = null;
      return;
    }
    const prev = prevPillRef.current;
    if (
      pill.animate &&
      prev !== null &&
      Math.abs(prev.left - pill.left) >= 1 &&
      !prefersReducedMotion() &&
      typeof stretchEl.animate === 'function'
    ) {
      stretchEl.animate(computePillStretchTransform(prev.left, pill.left, prev.width, pill.width), {
        duration: 220,
        easing: 'cubic-bezier(0.16, 1, 0.3, 1)',
      });
    }
    prevPillRef.current = { left: pill.left, width: pill.width };
  }, [pill]);
  const move = (event: KeyboardEvent, index: number) => {
    const last = enabled.length - 1;
    const at = enabled.indexOf(index);
    const target =
      event.key === 'ArrowRight' || event.key === 'ArrowDown'
        ? enabled[(at + 1) % enabled.length]
        : event.key === 'ArrowLeft' || event.key === 'ArrowUp'
          ? enabled[(at - 1 + enabled.length) % enabled.length]
          : event.key === 'Home'
            ? enabled[0]
            : event.key === 'End'
              ? enabled[last]
              : undefined;
    if (target === undefined) return;
    event.preventDefault();
    const option = options[target];
    if (option === undefined) return;
    onChange(option.value);
    refs.current[target]?.focus();
  };
  return (
    <div
      ref={trackRef}
      role="radiogroup"
      aria-label={label}
      data-segmented="track"
      data-wrapped={wrapped ? '' : undefined}
      className={cn(TRACK_CLS, 'relative', className, wrapped && 'rounded-(--radius-control)')}
    >
      {pill !== null && (
        <span
          aria-hidden="true"
          data-segmented="indicator"
          style={{
            width: `${pill.width}px`,
            height: `${pill.height}px`,
            transform: `translate3d(${pill.left}px, ${pill.top}px, 0)`,
            ...(pill.animate ? {} : { transition: 'none' }),
          }}
          className={cn(RADIO_PILL_CLS, wrapped && 'rounded-(--radius-tile)')}
        >
          <span ref={stretchRef} aria-hidden="true" className={PILL_SURFACE_CLS} />
        </span>
      )}
      {options.map((option, index) => {
        const checked = option.value === value;
        const button = (
          <Button
            key={option.value}
            ref={(el) => {
              if (el === null) {
                if (index < refs.current.length) refs.current[index] = null;
              } else {
                refs.current[index] = el;
              }
            }}
            variant="ghost"
            role="radio"
            aria-checked={checked}
            aria-label={option.ariaLabel}
            tabIndex={index === tabStop ? 0 : -1}
            disabled={option.disabled === true}
            data-active={checked ? '' : undefined}
            data-testid={option.testId}
            data-segmented="option"
            {...option.data}
            className={cn(
              optionClass(option),
              fullWidth && !wrapped && 'flex-1',
              RADIO_BUTTON_NEUTRAL_CLS,
              pill !== null ? OPTION_UNDER_PILL_CLS : OPTION_SELECTED_FACE_CLS,
              wrapped && 'rounded-(--radius-tile)',
              optionHandle,
            )}
            onClick={() => onChange(option.value)}
            onKeyDown={(event) => move(event, index)}
          >
            <OptionContent option={option} />
          </Button>
        );
        return option.ariaLabel === undefined ? (
          button
        ) : (
          <IconTooltip key={option.value} label={option.ariaLabel} trigger={button}>
            <OptionContent option={option} />
          </IconTooltip>
        );
      })}
    </div>
  );
}
