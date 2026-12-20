import { Dialog as DialogPrimitive } from '@base-ui/react/dialog';
import { cn } from 'cn';
import {
  AudioLines,
  ChevronLeft,
  ChevronRight,
  Download,
  ImageOff,
  Maximize,
  Minimize,
  VideoOff,
  X,
} from 'lucide-react';
import {
  type FocusEvent,
  type KeyboardEvent,
  type PointerEvent,
  type SyntheticEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from 'react';
import { mediaFileProblem, type WorkspaceFileNotice } from '../../../api/workspace-file.js';
import { IconTooltip } from '../../../components/icon-tooltip.js';
import { Button } from '../../../components/ui/button.js';
import { toastError } from '../../../components/ui/toaster.js';
import { useI18n } from '../../../i18n/provider.js';
import { truncateMiddle } from '../../../lib/truncate-middle.js';
import { useAttachmentFiles } from '../../file-data.js';
import {
  downloadFile,
  type FileTarget,
  type MediaGallery,
  type MediaKind,
  mediaKindOf,
} from '../../file-pane.js';
import { type Annotation, AnnotationLayer, useImageAnnotation } from '../artifact-annotations.js';
import { type CommentToggle, CommentToggleButton } from '../artifact-toolbar.js';
import { useFullscreen } from './deck-pager.js';
import { FILE_NOTICE, noticeAction } from './file-notice.js';
import { MAX_ZOOM, MIN_ZOOM, usePinchZoom, type Zoom, ZoomControl } from './zoom.js';

const NAME_MAX = 48;
const DRAG_SLOP = 4;
const SWIPE_LOCK_PX = 10;
const SWIPE_THRESHOLD_PX = 48;
const SWIPE_FLICK_PX = 28;
const SWIPE_FLICK_VELOCITY = 0.35;
const BOUNDARY_RESISTANCE = 0.25;
/** How long the controls wait for a still pointer before they step aside. */
const CONTROLS_IDLE_MS = 2500;
const NO_DRAG = '[-webkit-user-drag:none] select-none';
// The whole window is the stage; the medium keeps an 8px edge, or the device's safe area where that is larger. In the
// Mac desktop window it starts below the traffic lights' band (--titlebar-safe-top), so a video's own controls stay
// clear of them.
const STAGE =
  'absolute inset-0 flex p-2 pt-[max(0.5rem,var(--titlebar-safe-top))] pr-[max(0.5rem,env(safe-area-inset-right))] pb-[max(0.5rem,env(safe-area-inset-bottom))] pl-[max(0.5rem,env(safe-area-inset-left))]';
// A name or the tools float on a patch of the scrim: invisible on the scrim, a dark plate where they cross the medium.
const PLATE = 'pointer-events-auto rounded-(--radius-control) bg-(--lightbox-scrim)';
const NAV_PLATE =
  'pointer-events-auto rounded-(--radius-control) border border-border bg-(--lightbox-scrim) p-0.5';

type Problem = WorkspaceFileNotice | 'checking' | null;
type Size = { width: number; height: number };
type SwipeState = {
  pointerId: number;
  startX: number;
  startY: number;
  startTime: number;
  axis: 'x' | 'y' | null;
};

/**
 * An image, video or audio file opened from a conversation: in place, the medium filling the window on the lightbox
 * scrim, with its name and tools floating over it (reference: Orca's chat media viewer, a full-window canvas under a
 * floating top bar). The controls step aside while the pointer rests and come back on a pointer move, a tap or
 * keyboard focus. Escape, the close button or a click on the scrim closes it; an image zooms, pans and fits, a video
 * or audio file plays with the browser's own controls.
 */
export function MediaLightbox({
  gallery,
  onSelect,
  onClose,
}: {
  gallery: MediaGallery | null;
  onSelect: (index: number) => void;
  onClose: () => void;
}) {
  const target = gallery === null ? null : (gallery.items[gallery.index] ?? null);
  const kind = target === null ? null : mediaKindOf(target);
  const open = gallery !== null && target !== null && kind !== null;
  const { annotation, toggle: annotationToggle } = useImageAnnotation(
    open && kind === 'image' ? target : null,
  );
  return (
    <DialogPrimitive.Root
      open={open}
      modal
      onOpenChange={(nextOpen, details) => {
        if (nextOpen) return;
        if (details.reason === 'escape-key' && annotation?.on === true) {
          annotation.exit();
          return;
        }
        // Full screen takes the first Escape; the next one closes.
        if (details.reason === 'escape-key' && document.fullscreenElement !== null) return;
        onClose();
      }}
    >
      {open && (
        <LightboxBody
          gallery={gallery}
          target={target}
          kind={kind}
          annotation={annotation}
          annotationToggle={annotationToggle}
          onSelect={onSelect}
          onClose={onClose}
        />
      )}
    </DialogPrimitive.Root>
  );
}

function LightboxBody({
  gallery,
  target,
  kind,
  annotation,
  annotationToggle,
  onSelect,
  onClose,
}: {
  gallery: MediaGallery;
  target: FileTarget;
  kind: MediaKind;
  annotation: Annotation | null;
  annotationToggle: CommentToggle | null;
  onSelect: (index: number) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const itemKey = `${gallery.index}:${target.key}`;
  const [trackedItemKey, setTrackedItemKey] = useState(itemKey);
  // A media view reads no text, as a preview tile does not.
  const { src, downloadHref } = useAttachmentFiles(target.key, { tile: true, name: target.name });
  const downloadName = target.name.slice(target.name.lastIndexOf('/') + 1);
  const popupRef = useRef<HTMLDivElement | null>(null);
  const [popup, setPopup] = useState<HTMLDivElement | null>(null);
  const presenting = useFullscreen(popup);
  const [problem, setProblem] = useState<Problem>(null);
  const [attempt, setAttempt] = useState(0);
  const [ready, setReady] = useState(false);
  const [zoom, setZoom] = useState<Zoom>('fit');
  const [fitScale, setFitScale] = useState(1);
  const [dragX, setDragX] = useState(0);
  const [snapping, setSnapping] = useState(false);
  const press = useRef<{ x: number; y: number } | null>(null);
  const swipe = useRef<SwipeState | null>(null);
  const activeTouches = useRef(new Set<number>());
  const probeSeqRef = useRef(0);

  if (trackedItemKey !== itemKey) {
    setTrackedItemKey(itemKey);
    setProblem(null);
    setAttempt(0);
    setReady(false);
    setZoom('fit');
    setFitScale(1);
    setDragX(0);
    setSnapping(false);
    press.current = null;
    swipe.current = null;
    probeSeqRef.current += 1;
  }

  // The controls step aside only while there is a picture to look at.
  const controls = useIdleControls(
    ready && problem === null && kind !== 'audio' && annotation?.on !== true,
  );
  const wakeControls = controls.wake;
  const onReady = useCallback(() => setReady(true), []);
  const popupNode = useCallback((node: HTMLDivElement | null) => {
    popupRef.current = node;
    setPopup(node);
  }, []);

  const count = gallery.items.length;
  const multi = count > 1;
  const canPrev = gallery.index > 0;
  const canNext = gallery.index < count - 1;
  const allImages = multi && gallery.items.every((item) => mediaKindOf(item) === 'image');
  const prevLabel = allImages ? t('上一张') : t('上一个');
  const nextLabel = allImages ? t('下一张') : t('下一个');
  const canSwipe = multi && (problem !== null || (kind === 'image' && zoom === 'fit'));

  const goTo = useCallback(
    (nextIndex: number) => {
      const clamped = Math.max(0, Math.min(count - 1, nextIndex));
      if (clamped === gallery.index) return;
      wakeControls();
      onSelect(clamped);
    },
    [count, gallery.index, wakeControls, onSelect],
  );
  const goPrev = useCallback(() => goTo(gallery.index - 1), [goTo, gallery.index]);
  const goNext = useCallback(() => goTo(gallery.index + 1), [goTo, gallery.index]);

  useEffect(() => {
    const node = popupRef.current;
    if (node === null) return;
    const activeEl = document.activeElement;
    const disabledFocused = activeEl instanceof HTMLButtonElement && activeEl.disabled;
    if (disabledFocused || (activeEl !== null && activeEl !== node && !node.contains(activeEl))) {
      node.focus({ preventScroll: true });
    }
  }, [gallery.index, count]);

  useEffect(() => {
    return () => {
      probeSeqRef.current += 1;
    };
  }, []);

  const failed = () => {
    const seq = ++probeSeqRef.current;
    setReady(false);
    setProblem('checking');
    void mediaFileProblem(src).then((nextProblem) => {
      if (probeSeqRef.current !== seq) return;
      setProblem(nextProblem);
    });
  };
  const download = () => downloadFile(downloadHref, downloadName);
  // A press that starts and ends on the bare scrim, not on the media, the name or a control, and does not drag
  // closes, as a click on a dialog's backdrop does.
  const onScrim = (event: PointerEvent<HTMLElement>) =>
    event.target instanceof HTMLElement && event.target.hasAttribute('data-lightbox-scrim');
  const onPopupPointerDown = (event: PointerEvent<HTMLElement>) => {
    wakeControls();
    if (event.pointerType === 'touch') {
      activeTouches.current.add(event.pointerId);
      if (activeTouches.current.size > 1) {
        swipe.current = null;
        press.current = null;
        setSnapping(false);
        setDragX(0);
        return;
      }
      const onControl =
        event.target instanceof HTMLElement &&
        event.target.closest(
          'button, a, audio, video, [data-slot="lightbox-controls"], [data-slot="lightbox-nav"]',
        ) !== null;
      if (canSwipe && !onControl) {
        swipe.current = {
          pointerId: event.pointerId,
          startX: event.clientX,
          startY: event.clientY,
          startTime: performance.now(),
          axis: null,
        };
      } else {
        swipe.current = null;
      }
    }
    press.current = onScrim(event) ? { x: event.clientX, y: event.clientY } : null;
  };
  const onPopupPointerMove = (event: PointerEvent<HTMLElement>) => {
    wakeControls();
    const cur = swipe.current;
    if (
      cur === null ||
      event.pointerType !== 'touch' ||
      event.pointerId !== cur.pointerId ||
      activeTouches.current.size !== 1
    ) {
      return;
    }
    const dx = event.clientX - cur.startX;
    const dy = event.clientY - cur.startY;
    if (cur.axis === null) {
      if (Math.hypot(dx, dy) < SWIPE_LOCK_PX) return;
      if (Math.abs(dx) > Math.abs(dy) * 1.2) {
        cur.axis = 'x';
        press.current = null;
      } else {
        cur.axis = 'y';
        return;
      }
    }
    if (cur.axis !== 'x') return;
    const blocked = (dx > 0 && !canPrev) || (dx < 0 && !canNext);
    setSnapping(false);
    setDragX(blocked ? dx * BOUNDARY_RESISTANCE : dx);
  };
  const onPopupPointerUp = (event: PointerEvent<HTMLElement>) => {
    if (event.pointerType === 'touch') {
      activeTouches.current.delete(event.pointerId);
    }
    const cur = swipe.current;
    if (cur !== null && event.pointerType === 'touch' && event.pointerId === cur.pointerId) {
      swipe.current = null;
      if (cur.axis === 'x') {
        press.current = null;
        const dx = event.clientX - cur.startX;
        const dt = Math.max(1, performance.now() - cur.startTime);
        const velocity = Math.abs(dx) / dt;
        if (
          (dx <= -SWIPE_THRESHOLD_PX ||
            (dx <= -SWIPE_FLICK_PX && velocity >= SWIPE_FLICK_VELOCITY)) &&
          canNext
        ) {
          setSnapping(false);
          setDragX(0);
          goNext();
          return;
        }
        if (
          (dx >= SWIPE_THRESHOLD_PX ||
            (dx >= SWIPE_FLICK_PX && velocity >= SWIPE_FLICK_VELOCITY)) &&
          canPrev
        ) {
          setSnapping(false);
          setDragX(0);
          goPrev();
          return;
        }
        setSnapping(true);
        setDragX(0);
        return;
      }
    }
    const start = press.current;
    press.current = null;
    if (start === null || !onScrim(event)) return;
    if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > DRAG_SLOP) return;
    onClose();
  };
  const onPopupPointerCancel = (event: PointerEvent<HTMLElement>) => {
    if (event.pointerType === 'touch') {
      activeTouches.current.delete(event.pointerId);
    }
    press.current = null;
    if (swipe.current !== null && event.pointerId === swipe.current.pointerId) {
      swipe.current = null;
    }
    if (dragX !== 0) {
      setSnapping(true);
      setDragX(0);
    }
  };
  const onPopupKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (
      !multi ||
      event.defaultPrevented ||
      event.metaKey ||
      event.ctrlKey ||
      event.altKey ||
      event.shiftKey ||
      event.target instanceof HTMLMediaElement ||
      event.target instanceof HTMLTextAreaElement
    ) {
      return;
    }
    switch (event.key) {
      case 'ArrowLeft':
        event.preventDefault();
        goPrev();
        break;
      case 'ArrowRight':
        event.preventDefault();
        goNext();
        break;
      case 'Home':
        event.preventDefault();
        goTo(0);
        break;
      case 'End':
        event.preventDefault();
        goTo(count - 1);
        break;
      default:
        break;
    }
  };
  const fullscreen = () => {
    if (popup === null) return;
    if (presenting) {
      void document.exitFullscreen();
      return;
    }
    popup.requestFullscreen().catch((error: unknown) => toastError(t('未能全屏显示'), error));
  };
  const action =
    problem === null || problem === 'checking'
      ? null
      : noticeAction(problem, {
          onDownload: download,
          onRetry: () => {
            probeSeqRef.current += 1;
            setProblem(null);
            setAttempt((n) => n + 1);
          },
        });
  const fadeClass = !controls.shown
    ? 'opacity-0 transition-opacity duration-(--dur-overlay) ease-(--ease-out-strong)'
    : undefined;
  const swipeTransformStyle = dragX === 0 ? undefined : { transform: `translateX(${dragX}px)` };
  const swipeTransitionClass = snapping
    ? 'transition-transform duration-(--dur-fast) ease-(--ease-out-strong)'
    : undefined;

  return (
    <DialogPrimitive.Portal>
      <DialogPrimitive.Backdrop
        data-slot="lightbox-backdrop"
        className="fixed inset-0 z-(--z-dialog) bg-(--lightbox-scrim)"
      />
      <DialogPrimitive.Popup
        ref={popupNode}
        // Opening lands on the overlay itself, so the controls can step aside; Tab reaches them.
        initialFocus={popupRef}
        data-slot="lightbox"
        data-testid="media-lightbox"
        data-kind={kind}
        // A dark room in both themes: the browser's own player and scrollbars take their dark face too.
        className={cn(
          'fixed inset-0 z-(--z-dialog) text-(--lightbox-ink) outline-none scheme-dark',
          presenting && 'bg-(--lightbox-scrim)',
        )}
        onKeyDown={onPopupKeyDown}
        onPointerDown={onPopupPointerDown}
        onPointerMove={onPopupPointerMove}
        onPointerUp={onPopupPointerUp}
        onPointerCancel={onPopupPointerCancel}
      >
        {/* In the Mac desktop window the name starts after the traffic lights, as the sidebar's toolbar does. */}
        <div
          data-slot="lightbox-controls"
          data-testid="media-lightbox-controls"
          className={cn(
            'pointer-events-none absolute inset-x-0 top-0 z-10 flex items-start gap-3 p-2 pt-[max(0.5rem,env(safe-area-inset-top))] pr-[max(0.5rem,env(safe-area-inset-right))] pl-[max(0.5rem,env(safe-area-inset-left),var(--titlebar-inset-left))] text-content-secondary',
            fadeClass,
          )}
          {...controls.focusProps}
        >
          <div className="flex min-w-0 flex-1 items-center gap-2">
            <DialogPrimitive.Title
              data-testid="media-lightbox-name"
              title={target.name}
              className={cn(PLATE, 'm-0 min-w-0 truncate px-2 text-ui leading-8 font-normal')}
              {...controls.holdProps}
            >
              {truncateMiddle(target.name, NAME_MAX)}
            </DialogPrimitive.Title>
            {multi && (
              <>
                <span
                  data-testid="media-lightbox-counter"
                  aria-hidden="true"
                  className={cn(
                    PLATE,
                    'flex-none px-2 text-ui leading-8 text-(--lightbox-ink) tabular-nums',
                  )}
                  {...controls.holdProps}
                >
                  {gallery.index + 1} / {count}
                </span>
                <span className="sr-only" aria-live="polite" aria-atomic="true">
                  {t('第 {current} 项，共 {total} 项', {
                    current: gallery.index + 1,
                    total: count,
                  })}
                </span>
              </>
            )}
          </div>
          <div
            data-testid="media-lightbox-tools"
            className={cn(PLATE, 'flex flex-none items-center gap-0.5 p-0.5')}
            {...controls.holdProps}
          >
            {kind === 'image' && problem === null && annotationToggle !== null && (
              <CommentToggleButton comments={annotationToggle} />
            )}
            {kind === 'image' && problem === null && (
              <ZoomControl zoom={zoom} fitScale={fitScale} onChange={setZoom} keys={false} />
            )}
            {document.fullscreenEnabled && (
              <IconTooltip
                label={presenting ? t('退出全屏') : t('全屏')}
                side="bottom"
                trigger={
                  <Button
                    variant="ghost"
                    size="icon-sm"
                    data-testid="media-lightbox-fullscreen"
                    aria-pressed={presenting}
                    onClick={fullscreen}
                  />
                }
              >
                {presenting ? (
                  <Minimize aria-hidden className="size-4" />
                ) : (
                  <Maximize aria-hidden className="size-4" />
                )}
              </IconTooltip>
            )}
            <IconTooltip
              label={t('下载')}
              side="bottom"
              trigger={
                <Button
                  variant="ghost"
                  size="icon-sm"
                  data-testid="media-lightbox-download"
                  aria-label={t('下载')}
                  render={<a href={downloadHref} download={downloadName} />}
                />
              }
            >
              <Download aria-hidden className="size-4" />
            </IconTooltip>
            <IconTooltip
              label={t('关闭')}
              side="bottom"
              trigger={
                <DialogPrimitive.Close
                  data-testid="media-lightbox-close"
                  render={<Button variant="ghost" size="icon-sm" />}
                />
              }
            >
              <X aria-hidden className="size-4" />
            </IconTooltip>
          </div>
        </div>
        {multi && (
          <>
            <div
              data-slot="lightbox-nav"
              className={cn(
                'pointer-events-none absolute inset-y-0 left-0 z-10 flex items-center pl-[max(0.75rem,env(safe-area-inset-left))]',
                fadeClass,
              )}
              {...controls.focusProps}
            >
              <div className={NAV_PLATE} {...controls.holdProps}>
                <IconTooltip
                  label={prevLabel}
                  side="bottom"
                  trigger={
                    <Button
                      variant="ghost"
                      size="icon-lg"
                      data-testid="media-lightbox-prev"
                      aria-keyshortcuts="ArrowLeft"
                      disabled={!canPrev}
                      onClick={goPrev}
                      className="disabled:opacity-40"
                    />
                  }
                >
                  <ChevronLeft aria-hidden className="size-5" strokeWidth={1.75} />
                </IconTooltip>
              </div>
            </div>
            <div
              data-slot="lightbox-nav"
              className={cn(
                'pointer-events-none absolute inset-y-0 right-0 z-10 flex items-center pr-[max(0.75rem,env(safe-area-inset-right))]',
                fadeClass,
              )}
              {...controls.focusProps}
            >
              <div className={NAV_PLATE} {...controls.holdProps}>
                <IconTooltip
                  label={nextLabel}
                  side="bottom"
                  trigger={
                    <Button
                      variant="ghost"
                      size="icon-lg"
                      data-testid="media-lightbox-next"
                      aria-keyshortcuts="ArrowRight"
                      disabled={!canNext}
                      onClick={goNext}
                      className="disabled:opacity-40"
                    />
                  }
                >
                  <ChevronRight aria-hidden className="size-5" strokeWidth={1.75} />
                </IconTooltip>
              </div>
            </div>
          </>
        )}
        {problem !== null ? (
          <div
            data-lightbox-scrim
            data-testid="media-lightbox-stage"
            className={cn(
              STAGE,
              'items-center justify-center text-center text-ui',
              canSwipe && '[touch-action:pan-y_pinch-zoom]',
            )}
          >
            {problem !== 'checking' && (
              <span
                data-testid="workspace-file-notice"
                style={swipeTransformStyle}
                className={cn('flex max-w-96 flex-col items-center gap-3', swipeTransitionClass)}
              >
                {kind === 'image' ? (
                  <ImageOff aria-hidden className="size-5.5 opacity-60" strokeWidth={1.75} />
                ) : (
                  <VideoOff aria-hidden className="size-5.5 opacity-60" strokeWidth={1.75} />
                )}
                <span data-testid="media-lightbox-notice">{t(FILE_NOTICE[problem])}</span>
                {action !== null && (
                  <Button variant="secondary" onClick={action.onClick}>
                    {t(action.label)}
                  </Button>
                )}
              </span>
            )}
          </div>
        ) : kind === 'image' ? (
          <LightboxImage
            key={`${itemKey}:${attempt}`}
            name={target.name}
            src={src}
            zoom={zoom}
            swipeable={canSwipe}
            dragX={dragX}
            snapping={snapping}
            onZoom={setZoom}
            onFitScale={setFitScale}
            onReady={onReady}
            onError={failed}
            annotation={annotation}
          />
        ) : kind === 'video' ? (
          <LightboxVideo
            key={`${itemKey}:${attempt}`}
            name={target.name}
            src={src}
            onReady={onReady}
            onError={failed}
          />
        ) : (
          <div data-lightbox-scrim className={STAGE}>
            <div className="m-auto flex w-full max-w-chat flex-col items-center gap-3">
              <AudioLines aria-hidden className="size-5.5 opacity-60" strokeWidth={1.75} />
              <audio
                key={`${itemKey}:${attempt}`}
                data-testid="media-lightbox-audio"
                src={src}
                title={target.name}
                controls
                autoPlay
                preload="metadata"
                onError={failed}
                className="w-full"
              >
                <track kind="captions" />
              </audio>
            </div>
          </div>
        )}
      </DialogPrimitive.Popup>
    </DialogPrimitive.Portal>
  );
}

/**
 * Whether the overlay's controls show: always while `active` is false; otherwise until the pointer has rested for
 * CONTROLS_IDLE_MS, and again from the next pointer move, press or keyboard focus. A pointer over the controls or
 * keyboard focus inside them keeps them.
 */
function useIdleControls(active: boolean) {
  const [shown, setShown] = useState(true);
  const timer = useRef<number | undefined>(undefined);
  const held = useRef({ pointer: false, focus: false });
  const arm = useCallback(() => {
    window.clearTimeout(timer.current);
    if (!active || held.current.pointer || held.current.focus) return;
    timer.current = window.setTimeout(() => setShown(false), CONTROLS_IDLE_MS);
  }, [active]);
  const wake = useCallback(() => {
    setShown(true);
    arm();
  }, [arm]);
  useEffect(() => {
    wake();
    return () => window.clearTimeout(timer.current);
  }, [wake]);
  const hold = (what: 'pointer' | 'focus', on: boolean) => {
    held.current[what] = on;
    wake();
  };
  return {
    shown: shown || !active,
    wake,
    holdProps: {
      onPointerEnter: () => hold('pointer', true),
      onPointerLeave: () => hold('pointer', false),
    },
    focusProps: {
      onFocus: (event: FocusEvent<HTMLElement>) => {
        if (event.target.matches(':focus-visible')) hold('focus', true);
      },
      onBlur: (event: FocusEvent<HTMLElement>) => {
        if (!event.currentTarget.contains(event.relatedTarget)) hold('focus', false);
      },
    },
  };
}

/** The scale that fits a medium of this natural size inside the stage's padding box, aspect kept, at most `max`. */
function useFitScale(stage: HTMLElement | null, natural: Size | null, max: number): number | null {
  const [scale, setScale] = useState<number | null>(null);
  useEffect(() => {
    if (stage === null || natural === null) return;
    const measure = () => {
      const style = getComputedStyle(stage);
      const width =
        stage.clientWidth -
        Number.parseFloat(style.paddingLeft) -
        Number.parseFloat(style.paddingRight);
      const height =
        stage.clientHeight -
        Number.parseFloat(style.paddingTop) -
        Number.parseFloat(style.paddingBottom);
      setScale(Math.max(MIN_ZOOM, Math.min(max, width / natural.width, height / natural.height)));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(stage);
    window.addEventListener('resize', measure);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [stage, natural, max]);
  return scale;
}

function probeImageElementSize(blob: Blob, signal: AbortSignal): Promise<Size | null> {
  if (typeof URL.createObjectURL !== 'function' || typeof Image === 'undefined') {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    if (signal.aborted) {
      resolve(null);
      return;
    }
    const url = URL.createObjectURL(blob);
    const img = new Image();
    const done = (result: Size | null) => {
      signal.removeEventListener('abort', onAbort);
      URL.revokeObjectURL(url);
      resolve(result);
    };
    const onAbort = () => done(null);
    signal.addEventListener('abort', onAbort, { once: true });
    img.onload = () =>
      done(
        img.naturalWidth > 0 && img.naturalHeight > 0
          ? { width: img.naturalWidth, height: img.naturalHeight }
          : null,
      );
    img.onerror = () => done(null);
    img.src = url;
  });
}

function probeBlobSize(blob: Blob, signal: AbortSignal): Promise<Size | null> {
  if (typeof createImageBitmap === 'function') {
    return createImageBitmap(blob)
      .then((decoded) => {
        const { width, height } = decoded;
        decoded.close();
        return width > 0 && height > 0 ? { width, height } : null;
      })
      .catch(() => probeImageElementSize(blob, signal));
  }
  return probeImageElementSize(blob, signal);
}

function useProbedNaturalSize(src: string): Size | null {
  const [size, setSize] = useState<Size | null>(null);
  useEffect(() => {
    setSize(null);
    const abort = new AbortController();
    fetch(src, { credentials: 'same-origin', signal: abort.signal })
      .then((response) => {
        if (!response.ok) throw new Error(`image ${response.status}`);
        return response.blob();
      })
      .then((blob) => probeBlobSize(blob, abort.signal))
      .then((measured) => {
        if (!abort.signal.aborted && measured !== null) {
          setSize(measured);
        }
      })
      .catch(() => undefined);
    return () => {
      abort.abort();
    };
  }, [src]);
  return size;
}

function LightboxImage({
  name,
  src,
  zoom,
  swipeable,
  dragX,
  snapping,
  onZoom,
  onFitScale,
  onReady,
  onError,
  annotation,
}: {
  name: string;
  src: string;
  zoom: Zoom;
  annotation: Annotation | null;
  swipeable: boolean;
  dragX: number;
  snapping: boolean;
  onZoom: (next: Zoom) => void;
  onFitScale: (scale: number) => void;
  onReady: () => void;
  onError: () => void;
}) {
  const [stage, setStage] = useState<HTMLDivElement | null>(null);
  const [image, setImage] = useState<HTMLImageElement | null>(null);
  const imageRef = useRef<HTMLImageElement | null>(null);
  const imageNode = useCallback((node: HTMLImageElement | null) => {
    imageRef.current = node;
    setImage(node);
  }, []);
  const [natural, setNatural] = useState<Size | null>(null);
  const probed = useProbedNaturalSize(src);
  const size = probed ?? natural;
  // Fitting scales a small image up as far as the zoom range goes.
  const fitScale = useFitScale(stage, size, MAX_ZOOM) ?? 1;
  const drag = useRef<{ x: number; y: number; left: number; top: number } | null>(null);
  const [dragging, setDragging] = useState(false);

  useEffect(() => onFitScale(fitScale), [fitScale, onFitScale]);

  const scale = zoom === 'fit' ? fitScale : zoom;
  usePinchZoom({ stage, content: image, scale, onChange: onZoom });
  const fit = zoom === 'fit' || size === null;
  const pannable =
    !fit &&
    stage !== null &&
    size !== null &&
    (size.width * scale > stage.clientWidth || size.height * scale > stage.clientHeight);

  const onLoad = (event: SyntheticEvent<HTMLImageElement>) => {
    const el = event.currentTarget;
    if (probed === null && el.naturalWidth > 0 && el.naturalHeight > 0)
      setNatural({ width: el.naturalWidth, height: el.naturalHeight });
    onReady();
  };
  const onPointerDown = (event: PointerEvent<HTMLImageElement>) => {
    if (!pannable || stage === null || event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = {
      x: event.clientX,
      y: event.clientY,
      left: stage.scrollLeft,
      top: stage.scrollTop,
    };
    setDragging(true);
  };
  const onPointerMove = (event: PointerEvent<HTMLImageElement>) => {
    const start = drag.current;
    if (start === null || stage === null) return;
    stage.scrollLeft = start.left - (event.clientX - start.x);
    stage.scrollTop = start.top - (event.clientY - start.y);
  };
  const endDrag = () => {
    drag.current = null;
    setDragging(false);
  };

  const imageStyle =
    size === null
      ? dragX === 0
        ? undefined
        : { transform: `translateX(${dragX}px)` }
      : {
          width: size.width * scale,
          height: size.height * scale,
          ...(dragX === 0 ? {} : { transform: `translateX(${dragX}px)` }),
        };

  return (
    <div
      ref={setStage}
      data-lightbox-scrim
      data-testid="media-lightbox-stage"
      className={cn(
        STAGE,
        'overscroll-contain',
        fit ? 'overflow-hidden' : 'overflow-auto',
        fit && swipeable && '[touch-action:pan-y_pinch-zoom]',
      )}
    >
      <img
        ref={imageNode}
        data-testid="media-lightbox-image"
        src={src}
        alt={name}
        draggable={false}
        decoding="async"
        onLoad={onLoad}
        onError={onError}
        onDoubleClick={() =>
          onZoom(zoom === 'fit' ? Math.min(MAX_ZOOM, Math.max(1, fitScale * 2)) : 'fit')
        }
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        style={imageStyle}
        className={cn(
          NO_DRAG,
          'm-auto block flex-none',
          fit && 'rounded-(--radius-tile)',
          snapping && 'transition-transform duration-(--dur-fast) ease-(--ease-out-strong)',
          size === null ? 'max-h-full max-w-full object-contain' : 'max-w-none',
          pannable
            ? dragging
              ? 'cursor-grabbing'
              : 'cursor-grab'
            : fit
              ? 'cursor-zoom-in'
              : 'cursor-zoom-out',
        )}
      />
      {annotation !== null && <AnnotationLayer annotation={annotation} surfaceRef={imageRef} />}
    </div>
  );
}

/** A video fitted to the window, scaled up when smaller, so the browser's own controls run the width of the picture. */
function LightboxVideo({
  name,
  src,
  onReady,
  onError,
}: {
  name: string;
  src: string;
  onReady: () => void;
  onError: () => void;
}) {
  const [stage, setStage] = useState<HTMLDivElement | null>(null);
  const [natural, setNatural] = useState<Size | null>(null);
  const scale = useFitScale(stage, natural, Number.POSITIVE_INFINITY);
  const onMetadata = (event: SyntheticEvent<HTMLVideoElement>) => {
    const el = event.currentTarget;
    if (el.videoWidth > 0 && el.videoHeight > 0)
      setNatural({ width: el.videoWidth, height: el.videoHeight });
    onReady();
  };
  const size =
    natural === null || scale === null
      ? null
      : { width: natural.width * scale, height: natural.height * scale };

  return (
    <div ref={setStage} data-lightbox-scrim className={cn(STAGE, 'overflow-hidden')}>
      <video
        data-testid="media-lightbox-video"
        src={src}
        title={name}
        controls
        autoPlay
        playsInline
        preload="metadata"
        onLoadedMetadata={onMetadata}
        onError={onError}
        style={size ?? undefined}
        className={cn(
          'm-auto block flex-none rounded-(--radius-tile)',
          size === null && 'size-full',
        )}
      >
        <track kind="captions" />
      </video>
    </div>
  );
}
