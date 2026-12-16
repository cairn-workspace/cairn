import { Dialog as DialogPrimitive } from '@base-ui/react/dialog';
import { cn } from 'cn';
import { AudioLines, Download, ImageOff, Maximize, Minimize, VideoOff, X } from 'lucide-react';
import {
  type FocusEvent,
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
import { downloadFile, type FileTarget, type MediaKind, mediaKindOf } from '../../file-pane.js';
import { useFullscreen } from './deck-pager.js';
import { FILE_NOTICE, noticeAction } from './file-notice.js';
import { MAX_ZOOM, MIN_ZOOM, usePinchZoom, type Zoom, ZoomControl } from './zoom.js';

const NAME_MAX = 48;
const DRAG_SLOP = 4;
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

type Problem = WorkspaceFileNotice | 'checking' | null;
type Size = { width: number; height: number };

/**
 * An image, video or audio file opened from a conversation: in place, the medium filling the window on the lightbox
 * scrim, with its name and tools floating over it (reference: Orca's chat media viewer, a full-window canvas under a
 * floating top bar). The controls step aside while the pointer rests and come back on a pointer move, a tap or
 * keyboard focus. Escape, the close button or a click on the scrim closes it; an image zooms, pans and fits, a video
 * or audio file plays with the browser's own controls.
 */
export function MediaLightbox({
  target,
  onClose,
}: {
  target: FileTarget | null;
  onClose: () => void;
}) {
  const kind = target === null ? null : mediaKindOf(target);
  return (
    <DialogPrimitive.Root
      open={target !== null && kind !== null}
      modal
      onOpenChange={(open, details) => {
        if (open) return;
        // Full screen takes the first Escape; the next one closes.
        if (details.reason === 'escape-key' && document.fullscreenElement !== null) return;
        onClose();
      }}
    >
      {target !== null && kind !== null && (
        <LightboxBody key={target.key} target={target} kind={kind} onClose={onClose} />
      )}
    </DialogPrimitive.Root>
  );
}

function LightboxBody({
  target,
  kind,
  onClose,
}: {
  target: FileTarget;
  kind: MediaKind;
  onClose: () => void;
}) {
  const { t } = useI18n();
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
  const press = useRef<{ x: number; y: number } | null>(null);
  // The controls step aside only while there is a picture to look at.
  const controls = useIdleControls(ready && problem === null && kind !== 'audio');
  const onReady = useCallback(() => setReady(true), []);
  const popupNode = useCallback((node: HTMLDivElement | null) => {
    popupRef.current = node;
    setPopup(node);
  }, []);

  const failed = () => {
    setReady(false);
    setProblem('checking');
    void mediaFileProblem(src).then(setProblem);
  };
  const download = () => downloadFile(downloadHref, downloadName);
  // A press that starts and ends on the bare scrim, not on the media, the name or a control, and does not drag
  // closes, as a click on a dialog's backdrop does.
  const onScrim = (event: PointerEvent<HTMLElement>) =>
    event.target instanceof HTMLElement && event.target.hasAttribute('data-lightbox-scrim');
  const onScrimDown = (event: PointerEvent<HTMLElement>) => {
    controls.wake();
    press.current = onScrim(event) ? { x: event.clientX, y: event.clientY } : null;
  };
  const onScrimUp = (event: PointerEvent<HTMLElement>) => {
    const start = press.current;
    press.current = null;
    if (start === null || !onScrim(event)) return;
    if (Math.hypot(event.clientX - start.x, event.clientY - start.y) > DRAG_SLOP) return;
    onClose();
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
            setProblem(null);
            setAttempt((n) => n + 1);
          },
        });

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
        onPointerDown={onScrimDown}
        onPointerMove={controls.wake}
        onPointerUp={onScrimUp}
      >
        {/* In the Mac desktop window the name starts after the traffic lights, as the sidebar's toolbar does. */}
        <div
          data-slot="lightbox-controls"
          data-testid="media-lightbox-controls"
          className={cn(
            'pointer-events-none absolute inset-x-0 top-0 z-10 flex items-start gap-3 p-2 pt-[max(0.5rem,env(safe-area-inset-top))] pr-[max(0.5rem,env(safe-area-inset-right))] pl-[max(0.5rem,env(safe-area-inset-left),var(--titlebar-inset-left))] text-content-secondary',
            !controls.shown &&
              'opacity-0 transition-opacity duration-(--dur-overlay) ease-(--ease-out-strong)',
          )}
          {...controls.focusProps}
        >
          <div className="flex min-w-0 flex-1">
            <DialogPrimitive.Title
              data-testid="media-lightbox-name"
              title={target.name}
              className={cn(PLATE, 'm-0 min-w-0 truncate px-2 text-ui leading-8 font-normal')}
              {...controls.holdProps}
            >
              {truncateMiddle(target.name, NAME_MAX)}
            </DialogPrimitive.Title>
          </div>
          <div
            data-testid="media-lightbox-tools"
            className={cn(PLATE, 'flex flex-none items-center gap-0.5 p-0.5')}
            {...controls.holdProps}
          >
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
        {problem !== null ? (
          <div
            data-lightbox-scrim
            className={cn(STAGE, 'items-center justify-center text-center text-ui')}
          >
            {problem !== 'checking' && (
              <span
                data-testid="workspace-file-notice"
                className="flex max-w-96 flex-col items-center gap-3"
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
            key={attempt}
            name={target.name}
            src={src}
            zoom={zoom}
            onZoom={setZoom}
            onFitScale={setFitScale}
            onReady={onReady}
            onError={failed}
          />
        ) : kind === 'video' ? (
          <LightboxVideo
            key={attempt}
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
                key={attempt}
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
    return () => observer.disconnect();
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
  onZoom,
  onFitScale,
  onReady,
  onError,
}: {
  name: string;
  src: string;
  zoom: Zoom;
  onZoom: (next: Zoom) => void;
  onFitScale: (scale: number) => void;
  onReady: () => void;
  onError: () => void;
}) {
  const [stage, setStage] = useState<HTMLDivElement | null>(null);
  const [image, setImage] = useState<HTMLImageElement | null>(null);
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

  return (
    <div
      ref={setStage}
      data-lightbox-scrim
      data-testid="media-lightbox-stage"
      className={cn(STAGE, 'overscroll-contain', fit ? 'overflow-hidden' : 'overflow-auto')}
    >
      <img
        ref={setImage}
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
        style={
          size === null ? undefined : { width: size.width * scale, height: size.height * scale }
        }
        className={cn(
          NO_DRAG,
          'm-auto block flex-none',
          fit && 'rounded-(--radius-tile)',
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
