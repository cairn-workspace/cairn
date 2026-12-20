import { Copy, Minus, Square, X } from 'lucide-react';
import { type ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type { DesktopWindowFrameBridge, WindowControlAction } from '../desktop-env.js';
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
      {control('close', 'close', t('关闭'), <X aria-hidden="true" {...TOOLBAR_GLYPH_OPEN} />)}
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
    </div>
  );
}
