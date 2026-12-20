import { Copy, Minus, Square, X } from 'lucide-react';
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  type DesktopWindowFrameBridge,
  isWindowsDesktopShell,
  type WindowControlAction,
} from '../desktop-env.js';
import { useI18n } from '../i18n/provider.js';
import { ICON_BTN, IconTooltip, TOOLBAR_GLYPH_FRAMED, TOOLBAR_GLYPH_OPEN } from './icon-tooltip.js';
import { Button } from './ui/button.js';

type SnapPointer = 'idle' | 'hover' | 'press';

function useMaximized(frame: DesktopWindowFrameBridge): boolean {
  const [maximized, setMaximized] = useState(false);
  useEffect(() => {
    let live = true;
    void frame.isMaximized().then((value) => {
      if (live) setMaximized(value);
    });
    const stop = frame.onMaximizedChange(setMaximized);
    return () => {
      live = false;
      stop();
    };
  }, [frame]);
  return maximized;
}

function useSnapPointer(frame: DesktopWindowFrameBridge): SnapPointer {
  const [pointer, setPointer] = useState<SnapPointer>('idle');
  useEffect(
    () =>
      frame.onSnapPointer((kind) => {
        setPointer(kind === 'down' ? 'press' : kind === 'leave' ? 'idle' : 'hover');
      }),
    [frame],
  );
  return pointer;
}

function useSnapTarget(
  frame: DesktopWindowFrameBridge,
  button: React.RefObject<HTMLElement | null>,
) {
  useLayoutEffect(() => {
    const element = button.current;
    if (element === null) return;
    let resolution: MediaQueryList | null = null;
    const report = () => {
      const box = element.getBoundingClientRect();
      void frame.setSnapTarget({ x: box.left, y: box.top, width: box.width, height: box.height });
      resolution?.removeEventListener('change', report);
      resolution = window.matchMedia?.(`(resolution: ${window.devicePixelRatio}dppx)`) ?? null;
      resolution?.addEventListener('change', report);
    };
    report();
    window.addEventListener('resize', report);
    return () => {
      window.removeEventListener('resize', report);
      resolution?.removeEventListener('change', report);
      void frame.setSnapTarget(null);
    };
  }, [frame, button]);
}

export function WindowControls({ frame }: { frame: DesktopWindowFrameBridge }) {
  const { t } = useI18n();
  const maximized = useMaximized(frame);
  const snapPointer = useSnapPointer(frame);
  const maximizeRef = useRef<HTMLButtonElement>(null);
  useSnapTarget(frame, maximizeRef);

  const control = (
    name: string,
    action: WindowControlAction,
    label: string,
    glyph: ReactNode,
    extra?: { ref?: React.Ref<HTMLButtonElement>; pointer?: SnapPointer },
  ) => (
    <IconTooltip
      label={label}
      side="bottom"
      trigger={
        <Button
          ref={extra?.ref}
          type="button"
          variant="ghost"
          size="icon"
          aria-label={label}
          data-window-control={name}
          data-native-hover={extra?.pointer === 'hover' ? '' : undefined}
          data-pressed={extra?.pointer === 'press' ? '' : undefined}
          onClick={() => void frame.control(action)}
          className={`${ICON_BTN} data-native-hover:text-foreground`}
        />
      }
    >
      {glyph}
    </IconTooltip>
  );

  return (
    <div data-slot="window-controls" className="window-controls desktop-titlebar-no-drag">
      <span aria-hidden="true" className="mr-1 h-3 w-px flex-none rounded-full bg-border" />
      {control(
        'minimize',
        'minimize',
        t('最小化'),
        <Minus aria-hidden="true" {...TOOLBAR_GLYPH_OPEN} />,
      )}
      {control(
        maximized ? 'restore' : 'maximize',
        'toggle-maximize',
        maximized ? t('还原') : t('最大化'),
        maximized ? (
          <Copy aria-hidden="true" {...TOOLBAR_GLYPH_FRAMED} />
        ) : (
          <Square aria-hidden="true" {...TOOLBAR_GLYPH_FRAMED} />
        ),
        { ref: maximizeRef, pointer: snapPointer },
      )}
      {control('close', 'close', t('关闭'), <X aria-hidden="true" {...TOOLBAR_GLYPH_OPEN} />)}
    </div>
  );
}

const CORNER_SLACK = 16;

function followWindowCorner(reserve: HTMLSpanElement | null): (() => void) | undefined {
  const head = reserve?.parentElement;
  if (reserve == null || head == null) return undefined;
  const update = () => {
    const box = head.getBoundingClientRect();
    if (box.top <= CORNER_SLACK && box.right >= window.innerWidth - CORNER_SLACK) {
      reserve.setAttribute('data-at-corner', '');
    } else {
      reserve.removeAttribute('data-at-corner');
    }
  };
  const observer = new ResizeObserver(update);
  observer.observe(head);
  window.addEventListener('resize', update);
  update();
  return () => {
    observer.disconnect();
    window.removeEventListener('resize', update);
  };
}

export function WindowControlsReserve() {
  if (!isWindowsDesktopShell()) return null;
  return (
    <span
      ref={followWindowCorner}
      aria-hidden="true"
      data-slot="window-controls-reserve"
      className="window-controls-reserve"
    />
  );
}
