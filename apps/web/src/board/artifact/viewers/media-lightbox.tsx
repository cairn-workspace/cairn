import { Dialog as DialogPrimitive } from '@base-ui/react/dialog';
import { cn } from 'cn';
import { AudioLines, Download, ImageOff, Maximize, Minimize, VideoOff, X } from 'lucide-react';
import { type PointerEvent, type SyntheticEvent, useEffect, useRef, useState } from 'react';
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
import { MIN_ZOOM, usePinchZoom, type Zoom, ZoomControl } from './zoom.js';

const NAME_MAX = 48;
const DRAG_SLOP = 4;
const MEDIA_FIT = 'm-auto block max-h-full max-w-full rounded-(--radius-tile)';
const NO_DRAG = '[-webkit-user-drag:none] select-none';

type Problem = WorkspaceFileNotice | 'checking' | null;

/**
 * An image, video or audio file opened from a conversation: in place, over the whole window on the lightbox scrim
 * (reference: Paseo's attachment lightbox). Escape, the close button or a click on the scrim closes it; an image
 * zooms, pans and fits, a video or audio file plays with the browser's own controls.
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
  const [popup, setPopup] = useState<HTMLDivElement | null>(null);
  const presenting = useFullscreen(popup);
  const [problem, setProblem] = useState<Problem>(null);
  const [attempt, setAttempt] = useState(0);
  const [zoom, setZoom] = useState<Zoom>('fit');
  const [fitScale, setFitScale] = useState(1);
  const press = useRef<{ x: number; y: number } | null>(null);

  const failed = () => {
    setProblem('checking');
    void mediaFileProblem(src).then(setProblem);
  };
  const download = () => downloadFile(downloadHref, downloadName);
  // A press that starts and ends on the bare scrim, not on the media, the name or a control, and does not drag
  // closes, as a click on a dialog's backdrop does.
  const onScrim = (event: PointerEvent<HTMLElement>) =>
    event.target instanceof HTMLElement && event.target.hasAttribute('data-lightbox-scrim');
  const onScrimDown = (event: PointerEvent<HTMLElement>) => {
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
        ref={setPopup}
        data-slot="lightbox"
        data-testid="media-lightbox"
        data-kind={kind}
        className={cn(
          'fixed inset-0 z-(--z-dialog) flex flex-col text-(--lightbox-ink) outline-none',
          presenting && 'bg-(--lightbox-scrim)',
        )}
        onPointerDown={onScrimDown}
        onPointerUp={onScrimUp}
      >
        <div
          data-lightbox-scrim
          className="flex h-14 flex-none items-center gap-3 pr-3 pl-4 pt-[env(safe-area-inset-top)]"
        >
          <DialogPrimitive.Title
            data-testid="media-lightbox-name"
            title={target.name}
            className="m-0 min-w-0 flex-1 truncate text-ui font-normal"
          >
            {truncateMiddle(target.name, NAME_MAX)}
          </DialogPrimitive.Title>
          <div
            data-testid="media-lightbox-tools"
            className="flex flex-none items-center gap-0.5 rounded-(--radius-control) bg-popover p-0.5 text-popover-foreground shadow-(--e1)"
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
            className="grid min-h-0 flex-1 place-items-center px-6 pb-14 text-center text-ui"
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
            onError={failed}
          />
        ) : (
          <div
            data-lightbox-scrim
            className="flex min-h-0 flex-1 overflow-hidden px-4 pb-[max(1rem,env(safe-area-inset-bottom))]"
          >
            {kind === 'video' ? (
              <video
                key={attempt}
                data-testid="media-lightbox-video"
                src={src}
                title={target.name}
                controls
                autoPlay
                playsInline
                preload="metadata"
                onError={failed}
                className={cn(MEDIA_FIT, 'bg-(--screen-letterbox)')}
              >
                <track kind="captions" />
              </video>
            ) : (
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
            )}
          </div>
        )}
      </DialogPrimitive.Popup>
    </DialogPrimitive.Portal>
  );
}

function LightboxImage({
  name,
  src,
  zoom,
  onZoom,
  onFitScale,
  onError,
}: {
  name: string;
  src: string;
  zoom: Zoom;
  onZoom: (next: Zoom) => void;
  onFitScale: (scale: number) => void;
  onError: () => void;
}) {
  const [stage, setStage] = useState<HTMLDivElement | null>(null);
  const [image, setImage] = useState<HTMLImageElement | null>(null);
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(null);
  const [fitScale, setFit] = useState(1);
  const drag = useRef<{ x: number; y: number; left: number; top: number } | null>(null);
  const [dragging, setDragging] = useState(false);

  useEffect(() => {
    if (stage === null || natural === null) return;
    const measure = () => {
      const style = getComputedStyle(stage);
      const width = stage.clientWidth - Number.parseFloat(style.paddingLeft) * 2;
      const height =
        stage.clientHeight -
        Number.parseFloat(style.paddingTop) -
        Number.parseFloat(style.paddingBottom);
      const next = Math.max(MIN_ZOOM, Math.min(1, width / natural.width, height / natural.height));
      setFit(next);
      onFitScale(next);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(stage);
    return () => observer.disconnect();
  }, [stage, natural, onFitScale]);

  const scale = zoom === 'fit' ? fitScale : zoom;
  usePinchZoom({ stage, content: image, scale, onChange: onZoom });
  const fit = zoom === 'fit' || natural === null;
  const pannable =
    !fit &&
    stage !== null &&
    natural !== null &&
    (natural.width * scale > stage.clientWidth || natural.height * scale > stage.clientHeight);

  const onLoad = (event: SyntheticEvent<HTMLImageElement>) => {
    const el = event.currentTarget;
    if (el.naturalWidth > 0 && el.naturalHeight > 0)
      setNatural({ width: el.naturalWidth, height: el.naturalHeight });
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
      className="relative flex min-h-0 flex-1 overflow-auto overscroll-contain px-4 pb-[max(1rem,env(safe-area-inset-bottom))]"
    >
      <img
        ref={setImage}
        data-testid="media-lightbox-image"
        src={src}
        alt={name}
        draggable={false}
        onLoad={onLoad}
        onError={onError}
        onDoubleClick={() => onZoom(zoom === 'fit' ? Math.max(1, fitScale * 2) : 'fit')}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={endDrag}
        onPointerCancel={endDrag}
        style={
          fit || natural === null ? undefined : { width: natural.width * scale, maxWidth: 'none' }
        }
        className={cn(
          NO_DRAG,
          fit ? `${MEDIA_FIT} object-contain` : 'm-auto block max-h-none flex-none',
          natural === null && 'invisible',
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
