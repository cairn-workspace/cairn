import { attachmentExtOf, isVideoExt } from '@cairn/shared';
import { cn } from 'cn';
import { ArrowUpRight, Globe, Maximize2 } from 'lucide-react';
import { useCallback, useContext, useEffect, useId, useMemo, useRef, useState } from 'react';
import { useLocation } from 'react-router';
import { useArtifactOf } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { artifactTargetOf } from '../board/artifact/artifact-route.js';
import { PdfCover } from '../board/artifact/viewers/pdf-viewer.js';
import { FRAME_SANDBOX, injectBeforeBodyEnd, withPreviewCsp } from '../board/design/srcdoc.js';
import { useAttachmentFiles } from '../board/file-data.js';
import { attachmentUrl, OpenFileContext } from '../board/file-pane.js';
import { FileGlyph } from '../components/file-glyph.js';
import { IconTooltip } from '../components/icon-tooltip.js';
import { Button } from '../components/ui/button.js';
import { useI18n } from '../i18n/provider.js';
import { safeSessionStorage } from '../safe-storage.js';
import {
  attachmentDisplayExt,
  attachmentIdFromKey,
  isImageAttachmentKey,
} from './attachment-chip.js';
import { ChatImage, MEDIA_FRAME } from './chat-image.js';

const HTML_EXTS = new Set(['html', 'htm']);
const INLINE_HTML_MIN_HEIGHT = 320;
const INLINE_HTML_DEFAULT_HEIGHT = 560;
const INLINE_HTML_MAX_HEIGHT = 12000;
const INLINE_HTML_HEIGHT_PREFIX = 'cairn.inline-html-height.';
const INLINE_HTML_DOC_PREFIX = 'cairn.inline-html-doc.';
const INLINE_HTML_DOC_KEYS_INDEX = 'cairn.inline-html-doc-keys';
const INLINE_HTML_DOC_MAX_ENTRIES = 4;
const INLINE_HTML_DOC_MAX_BYTES = 262_144;
const inlineHtmlHeightCache = new Map<string, number>();
const inlineHtmlDocCache = new Map<string, string>();

function clampInlineHtmlHeight(height: number): number {
  return Math.min(INLINE_HTML_MAX_HEIGHT, Math.max(INLINE_HTML_MIN_HEIGHT, Math.round(height)));
}

function readCachedInlineHtmlHeight(attachmentKey: string): number | null {
  const mem = inlineHtmlHeightCache.get(attachmentKey);
  if (mem !== undefined) return mem;
  try {
    const raw = safeSessionStorage()?.getItem(`${INLINE_HTML_HEIGHT_PREFIX}${attachmentKey}`);
    if (raw == null) return null;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed <= 0) return null;
    const clamped = clampInlineHtmlHeight(parsed);
    inlineHtmlHeightCache.set(attachmentKey, clamped);
    return clamped;
  } catch {
    return null;
  }
}

function writeCachedInlineHtmlHeight(attachmentKey: string, height: number): void {
  inlineHtmlHeightCache.set(attachmentKey, height);
  try {
    safeSessionStorage()?.setItem(`${INLINE_HTML_HEIGHT_PREFIX}${attachmentKey}`, String(height));
  } catch (error) {
    console.debug('cairn: recoverable operation failed', error);
  }
}

function readCachedInlineHtmlDoc(attachmentKey: string): string | null {
  const mem = inlineHtmlDocCache.get(attachmentKey);
  if (mem !== undefined) return mem;
  try {
    const raw = safeSessionStorage()?.getItem(`${INLINE_HTML_DOC_PREFIX}${attachmentKey}`);
    if (raw == null || raw === '') return null;
    inlineHtmlDocCache.set(attachmentKey, raw);
    return raw;
  } catch (error) {
    console.debug('cairn: recoverable operation failed', error);
    return null;
  }
}

function writeCachedInlineHtmlDoc(attachmentKey: string, html: string): void {
  if (html.length > INLINE_HTML_DOC_MAX_BYTES) return;
  inlineHtmlDocCache.set(attachmentKey, html);
  try {
    const storage = safeSessionStorage();
    if (storage === null) return;
    const rawKeys = storage.getItem(INLINE_HTML_DOC_KEYS_INDEX);
    let keys: string[] = [];
    if (rawKeys !== null) {
      try {
        const parsed = JSON.parse(rawKeys) as unknown;
        if (Array.isArray(parsed)) {
          keys = parsed.filter((k): k is string => typeof k === 'string');
        }
      } catch (error) {
        console.debug('cairn: recoverable operation failed', error);
      }
    }
    const nextKeys = [...keys.filter((k) => k !== attachmentKey), attachmentKey];
    while (nextKeys.length > INLINE_HTML_DOC_MAX_ENTRIES) {
      const evicted = nextKeys.shift();
      if (evicted !== undefined) {
        storage.removeItem(`${INLINE_HTML_DOC_PREFIX}${evicted}`);
        inlineHtmlDocCache.delete(evicted);
      }
    }
    storage.setItem(`${INLINE_HTML_DOC_PREFIX}${attachmentKey}`, html);
    storage.setItem(INLINE_HTML_DOC_KEYS_INDEX, JSON.stringify(nextKeys));
  } catch (error) {
    console.debug('cairn: recoverable operation failed', error);
  }
}

export function isVideoAttachmentKey(key: string, name = ''): boolean {
  return isVideoExt(attachmentDisplayExt(key, name));
}

export function isHtmlAttachmentKey(key: string, name = ''): boolean {
  return HTML_EXTS.has(attachmentDisplayExt(key, name));
}

function withInlineHeightBridge(html: string, token: string): string {
  const tokenJson = JSON.stringify(token);
  const fitStyle =
    '<style data-cairn-inline-fit>html,body{height:auto !important;min-height:0 !important;overflow:hidden !important;}</style>';
  const script = `<script>(function(){var T=${tokenJson},raf=0,last=0,curScale=1,ignoreRo=false;function post(){raf=0;var d=document.documentElement,b=document.body;if(!b)return;if(d)d.style.zoom='';var sw=Math.max(b.scrollWidth,d?d.scrollWidth:0);var cw=window.innerWidth||(d?d.clientWidth:0);var cs=getComputedStyle(b);var mt=parseFloat(cs.marginTop)||0;var mb=parseFloat(cs.marginBottom)||0;var rawH=Math.max(b.scrollHeight,b.offsetHeight,b.getBoundingClientRect().height)+mt+mb;var scale=cw>0&&sw>cw+4?Math.max(0.45,cw/sw):1;if(d&&scale<0.995){d.style.zoom=String(scale);}if(Math.abs(scale-curScale)>0.004){curScale=scale;ignoreRo=true;requestAnimationFrame(function(){ignoreRo=false;});}var h=Math.ceil(rawH*scale);if(h>0&&h!==last){last=h;window.parent.postMessage({type:'cairn-inline-html-height',token:T,height:h},'*');}}function sched(){if(!raf)raf=requestAnimationFrame(post);}window.addEventListener('load',post);window.addEventListener('resize',sched);if(document.fonts&&document.fonts.ready){document.fonts.ready.then(sched);}if(typeof ResizeObserver!=='undefined'&&document.body){new ResizeObserver(function(){if(ignoreRo)return;sched();}).observe(document.body);}if(typeof MutationObserver!=='undefined'&&document.body){new MutationObserver(sched).observe(document.body,{childList:true,subtree:true,attributes:true});}window.addEventListener('click',function(){setTimeout(sched,0);},true);setTimeout(post,60);setTimeout(post,240);})();</script>`;
  return withPreviewCsp(injectBeforeBodyEnd(html, `${fitStyle}${script}`));
}

function HtmlPrototypeAttachment({
  name,
  attachmentKey,
  active,
  openFile,
}: {
  name: string;
  attachmentKey: string;
  active: boolean;
  openFile: ((target: { name: string; key: string }) => void) | undefined;
}) {
  const { t } = useI18n();
  const { live } = useLiveData();
  const artifact = useArtifactOf(attachmentIdFromKey(attachmentKey), live).data;
  const displayFileName = artifact?.fileName ?? name;
  const open =
    openFile === undefined
      ? undefined
      : () => openFile({ name: displayFileName, key: attachmentKey });
  const files = useAttachmentFiles(attachmentKey, { name: displayFileName });
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const bridgeToken = useId();
  const [height, setHeight] = useState(
    () => readCachedInlineHtmlHeight(attachmentKey) ?? INLINE_HTML_DEFAULT_HEIGHT,
  );
  const fetchedHtml = files.text.data;
  useEffect(() => {
    if (fetchedHtml !== undefined) {
      writeCachedInlineHtmlDoc(attachmentKey, fetchedHtml);
    }
  }, [attachmentKey, fetchedHtml]);
  const rawHtml = fetchedHtml ?? readCachedInlineHtmlDoc(attachmentKey) ?? undefined;
  const srcdoc = useMemo(
    () => (rawHtml === undefined ? null : withInlineHeightBridge(rawHtml, bridgeToken)),
    [rawHtml, bridgeToken],
  );

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source !== iframeRef.current?.contentWindow) return;
      const data = event.data as { type?: unknown; token?: unknown; height?: unknown } | null;
      if (
        data?.type !== 'cairn-inline-html-height' ||
        data.token !== bridgeToken ||
        typeof data.height !== 'number' ||
        !Number.isFinite(data.height)
      ) {
        return;
      }
      const next = clampInlineHtmlHeight(data.height);
      writeCachedInlineHtmlHeight(attachmentKey, next);
      setHeight(next);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [attachmentKey, bridgeToken]);

  if (files.text.isError) {
    return <ArtifactCard name={name} attachmentKey={attachmentKey} active={active} onOpen={open} />;
  }

  return (
    <div
      data-testid="chat-artifact-html"
      data-immersive-html="true"
      data-active={active || undefined}
      className={cn(
        'group/html relative my-2 w-full overflow-hidden rounded-(--radius-card) bg-card shadow-(--e1)',
        active && 'ring-1 ring-(--text-secondary)',
      )}
    >
      {open !== undefined && (
        <div className="absolute top-3 right-3 z-10 flex items-center gap-1.5">
          {artifact != null && artifact.versionSeq > 1 && (
            <span className="rounded-(--radius-control) border border-border/70 bg-card/95 px-2 py-1 text-caption text-content-secondary tabular-nums shadow-(--e1)">
              {t('第 {n} 版', { n: artifact.versionSeq })}
            </span>
          )}
          <IconTooltip
            label={t('在面板打开')}
            side="bottom"
            trigger={
              <Button
                variant="secondary"
                size="icon-sm"
                data-testid="chat-artifact-html-open"
                onClick={open}
                className="size-8 rounded-(--radius-control) border border-border/70 bg-card/95 text-content-secondary shadow-(--e1) hover:bg-card hover:text-foreground"
              />
            }
          >
            <Maximize2 aria-hidden className="size-3.5" />
          </IconTooltip>
        </div>
      )}
      {srcdoc === null && files.text.isPending ? (
        <div className="w-full animate-pulse bg-(--surface-1)" style={{ height }} />
      ) : srcdoc === null ? (
        <div className="w-full bg-(--surface-1)" style={{ height }} />
      ) : (
        <iframe
          ref={iframeRef}
          title={displayFileName}
          sandbox={FRAME_SANDBOX}
          scrolling="no"
          srcDoc={srcdoc}
          data-testid="chat-artifact-html-frame"
          className="block w-full overflow-hidden border-0 bg-canvas"
          style={{ height }}
        />
      )}
    </div>
  );
}

function VideoAttachment({
  src,
  name,
  open,
}: {
  src: string;
  name: string;
  open: (() => void) | undefined;
}) {
  const { t } = useI18n();
  const videoRef = useRef<HTMLVideoElement | null>(null);
  return (
    <div data-testid="chat-artifact-video" className="relative w-fit max-w-full">
      <video
        ref={videoRef}
        src={`${src}#t=0.1`}
        controls
        playsInline
        preload="metadata"
        aria-label={name}
        className={MEDIA_FRAME}
      >
        <track kind="captions" />
      </video>
      {open !== undefined && (
        <IconTooltip
          label={t('放大查看')}
          side="top"
          trigger={
            <Button
              variant="secondary"
              size="icon-sm"
              data-testid="chat-artifact-video-open"
              onClick={() => {
                videoRef.current?.pause();
                open();
              }}
              className="absolute top-2 right-2 shadow-(--popover-edge)"
            />
          }
        >
          <Maximize2 aria-hidden className="size-4" />
        </IconTooltip>
      )}
    </div>
  );
}

function stripExt(name: string): string {
  const ext = attachmentExtOf(name);
  return ext === '' ? name : name.slice(0, -(ext.length + 1));
}

function ImageAttachment({
  name,
  attachmentKey,
  onOpen,
  testId,
}: {
  name: string;
  attachmentKey: string;
  onOpen: (() => void) | undefined;
  testId: string;
}) {
  const { src } = useAttachmentFiles(attachmentKey, { name });
  return <ChatImage src={src} alt={name} name={name} onOpen={onOpen} testId={testId} />;
}

export function ChatImageComparison({
  items,
}: {
  items: readonly { name: string; key: string }[];
}) {
  const openFile = useContext(OpenFileContext);
  return (
    <div data-testid="chat-image-compare" className="grid w-full grid-cols-1 gap-2 sm:grid-cols-2">
      {items.map((item) => {
        const label = stripExt(item.name);
        const onOpen =
          openFile === undefined ? undefined : () => openFile({ name: item.name, key: item.key });
        return (
          <figure
            key={item.key}
            data-testid="chat-compare-item"
            className="m-0 flex min-w-0 flex-col gap-1.5"
          >
            <ImageAttachment
              name={item.name}
              attachmentKey={item.key}
              onOpen={onOpen}
              testId="chat-compare-image"
            />
            <figcaption
              data-testid="chat-compare-caption"
              title={label}
              className="truncate text-caption text-content-secondary"
            >
              {label}
            </figcaption>
          </figure>
        );
      })}
    </div>
  );
}

function ensureHtmlFileName(name: string, key: string): string {
  const lower = name.toLowerCase();
  if (lower.endsWith('.html') || lower.endsWith('.htm')) return name;
  const ext = attachmentExtOf(key);
  return ext === 'htm' ? `${name}.htm` : `${name}.html`;
}

export function PrototypeEntryRow({
  name,
  attachmentKey,
}: {
  name: string;
  attachmentKey: string;
}) {
  const { t } = useI18n();
  const { live } = useLiveData();
  const openFile = useContext(OpenFileContext);
  const { search } = useLocation();
  const artifact = useArtifactOf(attachmentIdFromKey(attachmentKey), live).data;
  const displayTitle = stripExt(artifact?.fileName ?? name);
  const targetName = ensureHtmlFileName(artifact?.fileName ?? name, attachmentKey);
  const active = artifactTargetOf(new URLSearchParams(search))?.key === attachmentKey;
  const open =
    openFile === undefined ? undefined : () => openFile({ name: targetName, key: attachmentKey });

  return (
    <Button
      variant="ghost"
      data-testid="chat-prototype-entry"
      data-active={active || undefined}
      disabled={open === undefined}
      onClick={open}
      className={cn(
        'flex h-auto min-h-11 w-fit max-w-[min(100%,32rem)] items-center justify-start gap-3 rounded-(--radius-control) bg-group px-3.5 py-2 text-left font-normal whitespace-normal hover:bg-(--hover-1) dark:hover:bg-(--hover-1)',
        active && 'ring-1 ring-(--text-secondary)',
      )}
    >
      <Globe aria-hidden="true" className="size-4 flex-none text-content-secondary" />
      <span className="flex min-w-0 flex-1 flex-col text-left">
        <span
          data-testid="chat-prototype-title"
          className="truncate text-ui font-medium text-foreground"
        >
          {displayTitle}
        </span>
        <span className="truncate text-caption text-content-secondary">
          {t('交互原型 · 在面板预览')}
        </span>
      </span>
      <ArrowUpRight aria-hidden="true" className="size-4 flex-none text-content-secondary" />
    </Button>
  );
}

export function ArtifactAttachment({
  name,
  attachmentKey,
}: {
  name: string;
  attachmentKey: string;
}) {
  const openFile = useContext(OpenFileContext);
  const { search } = useLocation();
  const active = artifactTargetOf(new URLSearchParams(search))?.key === attachmentKey;
  const open = openFile === undefined ? undefined : () => openFile({ name, key: attachmentKey });
  const src = attachmentUrl(attachmentKey);
  if (isImageAttachmentKey(attachmentKey, name)) {
    return (
      <ImageAttachment
        name={name}
        attachmentKey={attachmentKey}
        onOpen={open}
        testId="chat-artifact-image"
      />
    );
  }
  if (isVideoAttachmentKey(attachmentKey, name)) {
    return <VideoAttachment src={src} name={name} open={open} />;
  }
  if (isHtmlAttachmentKey(attachmentKey, name)) {
    return (
      <HtmlPrototypeAttachment
        name={name}
        attachmentKey={attachmentKey}
        active={active}
        openFile={openFile}
      />
    );
  }
  return <ArtifactCard name={name} attachmentKey={attachmentKey} active={active} onOpen={open} />;
}

function ArtifactCard({
  name,
  attachmentKey,
  active,
  onOpen,
}: {
  name: string;
  attachmentKey: string;
  active: boolean;
  onOpen: (() => void) | undefined;
}) {
  const { t } = useI18n();
  const { live } = useLiveData();
  const artifact = useArtifactOf(attachmentIdFromKey(attachmentKey), live).data;
  const displayFileName = artifact?.fileName ?? name;
  const ext = attachmentDisplayExt(attachmentKey, displayFileName).toUpperCase();
  const glyphName = attachmentExtOf(attachmentKey) === '' ? displayFileName : attachmentKey;
  const pdf = ext === 'PDF';
  const [pages, setPages] = useState<number | null>(null);
  const onPages = useCallback((n: number) => setPages(n), []);
  const meta = [
    t('文件 · {ext}', { ext }),
    pages === null ? '' : t('{n} 页', { n: pages }),
    artifact != null && artifact.versionSeq > 1 ? t('第 {n} 版', { n: artifact.versionSeq }) : '',
  ]
    .filter((part) => part !== '')
    .join(' · ');
  const body = (
    <>
      {pdf ? (
        <span className="flex h-16 w-12 flex-none items-start overflow-hidden rounded-(--radius-tile) bg-(--page-preview) shadow-(--e1)">
          <PdfCover src={attachmentUrl(attachmentKey)} width={48} onPages={onPages} />
        </span>
      ) : (
        <span className="flex size-8 flex-none items-center justify-center rounded-(--radius-control) bg-(--surface-1) shadow-(--e1)">
          <FileGlyph name={glyphName} />
        </span>
      )}
      <span className="flex min-w-0 flex-1 flex-col text-left">
        <span
          data-testid="chat-artifact-title"
          className="truncate text-ui font-medium text-foreground"
        >
          {stripExt(name)}
        </span>
        <span
          data-testid="chat-artifact-meta"
          className="truncate text-caption text-content-secondary tabular-nums"
        >
          {meta}
        </span>
      </span>
    </>
  );
  const frame = cn(
    'flex w-fit max-w-[min(100%,32rem)] items-center gap-3 rounded-(--radius-card) border border-border bg-card px-4 text-left transition-colors duration-(--dur-fast) ease-(--ease-standard)',
    pdf ? 'h-auto py-3' : 'h-16',
    active && 'border-(--text-secondary)',
  );
  if (onOpen === undefined) {
    return (
      <a
        data-testid="chat-artifact-card"
        href={`${attachmentUrl(attachmentKey)}?download=1`}
        download={name}
        className={cn(frame, 'no-underline hover:bg-(--hover-1)')}
      >
        {body}
      </a>
    );
  }
  return (
    <Button
      variant="ghost"
      data-testid="chat-artifact-card"
      data-active={active || undefined}
      aria-label={t('打开 {name}', { name })}
      onClick={onOpen}
      className={cn(
        frame,
        'justify-start text-left font-normal whitespace-normal hover:bg-(--hover-1) dark:hover:bg-(--hover-1)',
      )}
    >
      {body}
    </Button>
  );
}
