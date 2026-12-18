import { cn } from 'cn';
import { ImageOff } from 'lucide-react';
import { type CSSProperties, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { mediaFileProblem, type WorkspaceFileNotice } from '../api/workspace-file.js';
import { FILE_NOTICE } from '../board/artifact/viewers/file-notice.js';
import { Button } from '../components/ui/button.js';
import { useDelayedLoading } from '../hooks/use-delayed-loading.js';
import { useI18n } from '../i18n/provider.js';
import { truncateMiddle } from '../lib/truncate-middle.js';

/** A picture or video in a conversation, at its own size up to the reading column. */
export const MEDIA_FRAME =
  'block max-h-[min(28rem,60dvh)] max-w-full rounded-(--radius-tile) shadow-(--e1) bg-(--surface-1)';
/** Where a picture will stand before it has drawn, and where one that cannot draw says so: a screen's shape (V37). */
const PLACE =
  'flex aspect-[16/10] w-96 max-w-full rounded-(--radius-tile) shadow-(--e1) bg-(--surface-1)';
const NAME_MAX = 40;
const LOADED_IMAGE_SIZE_CACHE_MAX = 256;

export interface CachedImageSize {
  width: number;
  height: number;
}

const loadedImageSizes = new Map<string, CachedImageSize>();

export function getCachedImageSize(src: string): CachedImageSize | null {
  const hit = loadedImageSizes.get(src);
  if (hit === undefined) return null;
  loadedImageSizes.delete(src);
  loadedImageSizes.set(src, hit);
  return hit;
}

export function rememberLoadedImageSize(src: string, width: number, height: number): void {
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return;
  loadedImageSizes.delete(src);
  loadedImageSizes.set(src, { width, height });
  while (loadedImageSizes.size > LOADED_IMAGE_SIZE_CACHE_MAX) {
    const oldest = loadedImageSizes.keys().next().value;
    if (oldest === undefined) break;
    loadedImageSizes.delete(oldest);
  }
}

export function reservedImageFrameStyle(size: CachedImageSize | null): CSSProperties | undefined {
  if (size === null) return undefined;
  return {
    aspectRatio: `${size.width} / ${size.height}`,
    width: `min(${size.width}px, calc(min(28rem, 60dvh) * ${size.width} / ${size.height}))`,
  };
}

type State = 'loading' | 'ready' | 'broken';

/**
 * A picture a conversation shows in place, an attached one or a runner file a reply writes as a Markdown image: it
 * holds a screen-shaped place while its bytes arrive (blank, then a skeleton after 200 ms, A4), draws at its own size
 * once they have, and, when it cannot draw, says why in that same place. A click opens it in the media overlay (C58).
 */
export function ChatImage({
  src,
  alt,
  name,
  onOpen,
  testId,
  workspaceFile,
}: {
  src: string;
  alt: string;
  /** The file's name or path, said when the picture cannot draw. */
  name: string;
  onOpen: (() => void) | undefined;
  testId: string;
  workspaceFile?: string;
}) {
  const { t } = useI18n();
  const imgSrc = src.startsWith('/api/attachments/') && !src.includes('?') ? `${src}?w=960` : src;
  const cachedSize = getCachedImageSize(imgSrc);
  const [trackedSrc, setTrackedSrc] = useState(imgSrc);
  const [state, setState] = useState<State>(() => (cachedSize !== null ? 'ready' : 'loading'));
  const [naturalSize, setNaturalSize] = useState<CachedImageSize | null>(() => cachedSize);
  const [problem, setProblem] = useState<WorkspaceFileNotice | null>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const probeSeqRef = useRef(0);
  if (trackedSrc !== imgSrc) {
    setTrackedSrc(imgSrc);
    setNaturalSize(cachedSize);
    setState(cachedSize !== null ? 'ready' : 'loading');
    setProblem(null);
    probeSeqRef.current += 1;
  }
  useLayoutEffect(() => {
    if (state !== 'loading') return;
    const img = imgRef.current;
    if (img?.complete && img.naturalWidth > 0) {
      const size = { width: img.naturalWidth, height: img.naturalHeight };
      rememberLoadedImageSize(imgSrc, size.width, size.height);
      setNaturalSize(size);
      setState('ready');
    }
  }, [imgSrc, state]);
  const waiting = useDelayedLoading(state === 'loading');
  useEffect(() => {
    return () => {
      probeSeqRef.current += 1;
    };
  }, []);
  const fail = () => {
    const seq = ++probeSeqRef.current;
    loadedImageSizes.delete(imgSrc);
    setNaturalSize(null);
    setState('broken');
    void mediaFileProblem(src).then((nextProblem) => {
      if (probeSeqRef.current !== seq) return;
      setProblem(nextProblem);
    });
  };
  const frameStyle = state === 'ready' ? reservedImageFrameStyle(naturalSize) : undefined;
  return (
    <span
      data-testid={testId}
      data-state={state}
      data-workspace-file={workspaceFile}
      className="inline-block max-w-full align-top"
    >
      <Button
        variant="ghost"
        aria-label={t('打开 {name}', { name: alt })}
        disabled={onOpen === undefined}
        onClick={onOpen}
        className="relative block h-auto max-w-full cursor-zoom-in rounded-(--radius-tile) p-0 whitespace-normal hover:bg-transparent disabled:cursor-default disabled:opacity-100 dark:hover:bg-transparent"
      >
        {state !== 'broken' && (
          <img
            ref={imgRef}
            src={imgSrc}
            alt={alt}
            loading="eager"
            decoding="async"
            style={frameStyle}
            onLoad={(event) => {
              const target = event.currentTarget;
              if (target.naturalWidth > 0 && target.naturalHeight > 0) {
                const size = { width: target.naturalWidth, height: target.naturalHeight };
                rememberLoadedImageSize(imgSrc, size.width, size.height);
                setNaturalSize(size);
              }
              setState('ready');
            }}
            onError={fail}
            className={cn(
              MEDIA_FRAME,
              'h-auto [-webkit-user-drag:none]',
              state === 'loading' && 'absolute inset-0 size-full opacity-0',
            )}
          />
        )}
        {state === 'loading' && (
          <span aria-hidden className={cn(PLACE, waiting && 'animate-pulse')} />
        )}
        {state === 'broken' && (
          <span
            className={cn(
              PLACE,
              'flex-col items-center justify-center gap-2 px-4 text-center font-normal',
            )}
          >
            <ImageOff aria-hidden className="size-5 text-content-secondary" strokeWidth={1.75} />
            <span title={name} className="max-w-full truncate text-ui text-foreground">
              {truncateMiddle(name, NAME_MAX)}
            </span>
            <span className="min-h-4.5 text-caption text-content-secondary">
              {problem === null ? '' : t(FILE_NOTICE[problem])}
            </span>
          </span>
        )}
      </Button>
    </span>
  );
}
