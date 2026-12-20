import { ChevronLeft, ChevronRight, Play } from 'lucide-react';
import { type RefObject, useEffect, useState } from 'react';
import { IconTooltip } from '../../../components/icon-tooltip.js';
import { Button } from '../../../components/ui/button.js';
import { toastError } from '../../../components/ui/toaster.js';
import { useI18n } from '../../../i18n/provider.js';
import { type Annotation, AnnotationLayer } from '../artifact-annotations.js';
import { FRAME_SANDBOX, handlePreviewOpenLinkMessage } from '../srcdoc.js';

export interface HtmlDeckController {
  readonly slide: number;
  readonly shown: number | null;
  readonly count: number | null;
  readonly go: (index: number) => void;
  readonly step: (delta: number) => void;
}

export const DECK_KEYS: Record<string, number> = {
  ArrowRight: 1,
  ArrowDown: 1,
  PageDown: 1,
  ArrowLeft: -1,
  ArrowUp: -1,
  PageUp: -1,
};

export function useFullscreen(element: HTMLElement | null): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    const sync = () => setOn(element !== null && document.fullscreenElement === element);
    document.addEventListener('fullscreenchange', sync);
    return () => document.removeEventListener('fullscreenchange', sync);
  }, [element]);
  return on;
}

export function DeckPager({
  current,
  count,
  presenting,
  shell,
  onGo,
}: {
  current: number;
  count: number;
  presenting: boolean;
  shell: HTMLElement | null;
  onGo: (index: number) => void;
}) {
  const { t } = useI18n();
  return (
    <div className="absolute right-3 bottom-3 z-10 flex items-center gap-0.5 rounded-(--radius-control) bg-popover p-0.5 shadow-(--e1)">
      <IconTooltip
        label={t('上一页')}
        side="top"
        trigger={
          <Button
            variant="ghost"
            size="icon-sm"
            data-testid="artifact-deck-prev"
            disabled={current === 0}
            onClick={() => onGo(current - 1)}
          />
        }
      >
        <ChevronLeft aria-hidden className="size-4" />
      </IconTooltip>
      <span
        data-testid="artifact-deck-position"
        className="min-w-10 text-center text-ui text-content-secondary tabular-nums"
      >
        {current + 1} / {count}
      </span>
      <IconTooltip
        label={t('下一页')}
        side="top"
        trigger={
          <Button
            variant="ghost"
            size="icon-sm"
            data-testid="artifact-deck-next"
            disabled={current === count - 1}
            onClick={() => onGo(current + 1)}
          />
        }
      >
        <ChevronRight aria-hidden className="size-4" />
      </IconTooltip>
      {!presenting && shell !== null && document.fullscreenEnabled && (
        <IconTooltip
          label={t('放映')}
          side="top"
          trigger={
            <Button
              variant="ghost"
              size="icon-sm"
              data-testid="artifact-deck-present"
              onClick={() => {
                shell.focus({ preventScroll: true });
                shell
                  .requestFullscreen()
                  .catch((error: unknown) => toastError(t('未能全屏放映'), error));
              }}
            />
          }
        >
          <Play aria-hidden className="size-4" />
        </IconTooltip>
      )}
    </div>
  );
}

export function HtmlPreviewStage({
  deck,
  slides,
  frameRef,
  srcdoc,
  title,
  frameKey,
  shellTestId,
  frameTestId,
  shellClassName,
  pageFrameClassName,
  annotation = null,
}: {
  deck: boolean;
  slides: HtmlDeckController;
  frameRef: RefObject<HTMLIFrameElement | null>;
  srcdoc: string;
  title: string;
  frameKey?: string;
  shellTestId?: string;
  frameTestId?: string | undefined;
  shellClassName?: string;
  pageFrameClassName: string;
  annotation?: Annotation | null;
}) {
  const [deckShell, setDeckShell] = useState<HTMLDivElement | null>(null);
  const presenting = useFullscreen(deckShell);
  const { step: stepSlide } = slides;

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      handlePreviewOpenLinkMessage(event, frameRef.current?.contentWindow);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [frameRef]);

  useEffect(() => {
    if (!deck || deckShell === null) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      const step = DECK_KEYS[event.key];
      if (step === undefined || event.defaultPrevented) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      if (
        event.target instanceof HTMLElement &&
        (event.target.isContentEditable || event.target.closest('input, textarea, select') !== null)
      ) {
        return;
      }
      event.preventDefault();
      stepSlide(step);
    };
    deckShell.addEventListener('keydown', onKeyDown);
    return () => deckShell.removeEventListener('keydown', onKeyDown);
  }, [deck, deckShell, stepSlide]);

  return (
    <div
      ref={setDeckShell}
      tabIndex={-1}
      data-testid={deck ? 'artifact-slides' : shellTestId}
      data-current={deck && slides.shown !== null ? slides.shown + 1 : undefined}
      className={
        shellClassName ??
        'relative flex min-h-0 flex-1 flex-col items-center justify-center overflow-auto bg-(--surface-1) p-3 outline-none'
      }
    >
      {deck ? (
        <div
          data-testid={frameTestId !== undefined ? 'design-stage' : undefined}
          className="relative aspect-video w-full max-h-full max-w-full overflow-hidden rounded-(--radius-control) border border-border bg-(--page-preview)"
        >
          <iframe
            key={frameKey}
            ref={frameRef}
            data-testid={frameTestId}
            srcDoc={srcdoc}
            sandbox={FRAME_SANDBOX}
            title={title}
            className="h-full w-full bg-(--page-preview)"
          />
        </div>
      ) : (
        <iframe
          key={frameKey}
          ref={frameRef}
          data-testid={frameTestId}
          srcDoc={srcdoc}
          sandbox={FRAME_SANDBOX}
          title={title}
          className={pageFrameClassName}
        />
      )}
      {!deck && annotation !== null && (
        <AnnotationLayer annotation={annotation} surfaceRef={frameRef} />
      )}
      {deck && slides.count !== null && (
        <DeckPager
          current={slides.shown ?? slides.slide}
          count={slides.count}
          presenting={presenting}
          shell={deckShell}
          onGo={slides.go}
        />
      )}
    </div>
  );
}
