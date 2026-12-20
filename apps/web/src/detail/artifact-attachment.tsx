import { attachmentExtOf, isVideoExt } from '@cairn/shared';
import { cn } from 'cn';
import { ArrowUpRight, Globe, Maximize2 } from 'lucide-react';
import {
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useLocation } from 'react-router';
import { useArtifactOf } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { artifactTargetOf } from '../board/artifact/artifact-route.js';
import {
  findInlineScrollContainer,
  useInlineHtmlKeepAlive,
} from '../board/artifact/inline-html-keepalive.js';
import { MediaGalleryScope } from '../board/artifact/media-gallery.js';
import {
  useInitialPreviewTheme,
  useSyncPreviewIframeTheme,
} from '../board/artifact/preview-theme-sync.js';
import {
  designSrcdoc,
  FRAME_SANDBOX,
  handlePreviewOpenLinkMessage,
  withPreviewCsp,
} from '../board/artifact/srcdoc.js';
import { PdfCover } from '../board/artifact/viewers/pdf-viewer.js';
import { useAttachmentFiles } from '../board/file-data.js';
import { attachmentUrl, mediaKindOf, type OpenFile, OpenFileContext } from '../board/file-pane.js';
import { FileGlyph } from '../components/file-glyph.js';
import { IconTooltip } from '../components/icon-tooltip.js';
import { Button } from '../components/ui/button.js';
import { useI18n } from '../i18n/provider.js';
import {
  attachmentDisplayExt,
  attachmentIdFromKey,
  isImageAttachmentKey,
} from './attachment-chip.js';
import { ChatImage, MEDIA_FRAME } from './chat-image.js';
import { InlineHtmlKeyContext, isHtmlAttachmentKey } from './inline-html-policy.js';

export { isHtmlAttachmentKey };

const INLINE_HTML_FRAME_CLS = 'h-[min(380px,48dvh)] w-full sm:h-[560px]';

export function isVideoAttachmentKey(key: string, name = ''): boolean {
  return isVideoExt(attachmentDisplayExt(key, name));
}

function formatAttachmentTypeLabel(ext: string, fallback: string): string {
  if (ext === '') return fallback;
  if (ext === 'md' || ext === 'markdown') return 'Markdown';
  return ext.toUpperCase();
}

function AttachmentFileCard({
  name,
  attachmentKey,
  active,
  openFile,
  forceHtml = false,
  wrapperTestId,
  buttonTestId,
  titleTestId,
  metaTestId,
}: {
  name: string;
  attachmentKey: string;
  active: boolean;
  openFile: ((target: { name: string; key: string }) => void) | undefined;
  forceHtml?: boolean;
  wrapperTestId?: string;
  buttonTestId: string;
  titleTestId: string;
  metaTestId?: string;
}) {
  const { t } = useI18n();
  const { live } = useLiveData();
  const artifact = useArtifactOf(attachmentIdFromKey(attachmentKey), live).data;
  const displayFileName = artifact?.fileName ?? name;
  const rawExt = attachmentDisplayExt(attachmentKey, displayFileName);
  const isHtml = forceHtml || isHtmlAttachmentKey(attachmentKey, displayFileName);
  const pdf = !isHtml && rawExt === 'pdf';
  const kind = isHtml ? 'html' : pdf ? 'pdf' : 'file';
  const glyphName = attachmentExtOf(attachmentKey) === '' ? displayFileName : attachmentKey;
  const targetName = isHtml ? ensureHtmlFileName(displayFileName, attachmentKey) : displayFileName;
  const onOpen =
    openFile === undefined ? undefined : () => openFile({ name: targetName, key: attachmentKey });
  const [pages, setPages] = useState<number | null>(null);
  const onPages = useCallback((n: number) => setPages(n), []);
  const versionPart =
    artifact != null && artifact.versionSeq > 1 ? t('第 {n} 版', { n: artifact.versionSeq }) : '';
  const subtitle = isHtml
    ? [t('HTML · 在面板预览'), versionPart].filter((part) => part !== '').join(' · ')
    : [
        formatAttachmentTypeLabel(rawExt, t('文件附件')),
        pages === null ? '' : t('{n} 页', { n: pages }),
        versionPart,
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
        <span
          data-slot="attachment-card-icon"
          className="flex size-9 flex-none items-center justify-center rounded-(--radius-control) bg-group"
        >
          {isHtml ? (
            <Globe aria-hidden="true" className="size-4 text-content-secondary" />
          ) : (
            <FileGlyph name={glyphName} />
          )}
        </span>
      )}
      <span className="flex min-w-0 flex-1 flex-col text-left">
        <span
          data-testid={titleTestId}
          title={displayFileName}
          className="truncate text-ui font-medium text-foreground"
        >
          {stripExt(displayFileName)}
        </span>
        <span
          data-testid={metaTestId}
          className="truncate text-caption text-content-secondary tabular-nums"
        >
          {subtitle}
        </span>
      </span>
      <ArrowUpRight
        aria-hidden="true"
        data-slot="attachment-card-arrow"
        className={cn(
          'size-4 flex-none transition-colors duration-(--dur-fast) ease-(--ease-standard)',
          active
            ? 'text-content-secondary'
            : 'text-content-faint group-hover/card:text-content-secondary',
        )}
      />
    </>
  );
  const frame = cn(
    'group/card flex w-fit max-w-[min(100%,32rem)] min-w-0 items-center justify-start gap-3 rounded-(--radius-card) border-0 bg-card px-3 text-left font-normal whitespace-normal shadow-(--e1) transition-colors duration-(--dur-fast) ease-(--ease-standard)',
    pdf ? 'h-auto py-3' : 'h-auto min-h-14 py-2',
  );
  const control =
    onOpen === undefined && !isHtml ? (
      <a
        data-testid={buttonTestId}
        data-attachment-card="true"
        data-attachment-kind={kind}
        href={`${attachmentUrl(attachmentKey)}?download=1`}
        download={displayFileName}
        className={cn(frame, 'no-underline')}
      >
        {body}
      </a>
    ) : (
      <Button
        variant="ghost"
        data-testid={buttonTestId}
        data-attachment-card="true"
        data-attachment-kind={kind}
        data-active={active || undefined}
        aria-label={t('打开 {name}', { name: displayFileName })}
        disabled={onOpen === undefined}
        onClick={onOpen}
        className={frame}
      >
        {body}
      </Button>
    );
  if (wrapperTestId === undefined) return control;
  return (
    <div data-testid={wrapperTestId} data-active={active || undefined}>
      {control}
    </div>
  );
}

function HtmlPrototypeCard({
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
  return (
    <AttachmentFileCard
      name={name}
      attachmentKey={attachmentKey}
      active={active}
      openFile={openFile}
      forceHtml
      wrapperTestId="chat-artifact-html"
      buttonTestId="chat-artifact-html-open"
      titleTestId="chat-prototype-title"
      metaTestId="chat-artifact-meta"
    />
  );
}

function HtmlInlinePreview({
  name,
  attachmentKey,
  active,
  openFile,
}: {
  name: string;
  attachmentKey: string;
  active: boolean;
  openFile: OpenFile | undefined;
}) {
  const { t } = useI18n();
  const { live } = useLiveData();
  const artifact = useArtifactOf(attachmentIdFromKey(attachmentKey), live).data;
  const displayFileName = artifact?.fileName ?? name;
  const targetName = ensureHtmlFileName(displayFileName, attachmentKey);
  const open =
    openFile === undefined
      ? undefined
      : () =>
          openFile({ name: targetName, key: attachmentKey }, null, undefined, { maximize: true });
  const files = useAttachmentFiles(attachmentKey, { name: displayFileName });
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const slotRef = useRef<HTMLDivElement | null>(null);
  const controlsRef = useRef<HTMLDivElement | null>(null);
  const keepAlive = useInlineHtmlKeepAlive();
  const initialTheme = useInitialPreviewTheme();
  useSyncPreviewIframeTheme(frameRef);
  const fetchedHtml = files.text.data;
  const srcdoc = useMemo(
    () =>
      fetchedHtml === undefined ? null : designSrcdoc(withPreviewCsp(fetchedHtml), initialTheme),
    [fetchedHtml, initialTheme],
  );

  useEffect(() => {
    if (keepAlive !== null) return;
    const onMessage = (event: MessageEvent) => {
      handlePreviewOpenLinkMessage(event, frameRef.current?.contentWindow);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [keepAlive]);

  const versionSeq = artifact?.versionSeq;
  const versionLabel =
    versionSeq != null && versionSeq > 1 ? t('第 {n} 版', { n: versionSeq }) : undefined;
  const openLabel = t('全屏');

  useLayoutEffect(() => {
    const slotEl = slotRef.current;
    if (keepAlive === null || srcdoc === null || slotEl === null) return;
    keepAlive.registerSlot({
      key: attachmentKey,
      title: displayFileName,
      srcdoc,
      slotEl,
      scrollContainerEl: findInlineScrollContainer(slotEl),
      controlsEl: controlsRef.current,
      frameAriaTitle: displayFileName,
    });
    return () => {
      keepAlive.detachSlot(attachmentKey, slotEl);
    };
  }, [
    attachmentKey,
    displayFileName,
    keepAlive,
    open,
    openLabel,
    srcdoc,
    versionLabel,
    versionSeq,
  ]);

  if (files.text.isError) {
    return (
      <HtmlPrototypeCard
        name={name}
        attachmentKey={attachmentKey}
        active={active}
        openFile={openFile}
      />
    );
  }

  return (
    <div
      data-testid="chat-artifact-html"
      data-immersive-html="true"
      data-active={active || undefined}
      className={cn(
        'group/html relative my-2 w-full overflow-hidden rounded-(--radius-card) border border-border/70 bg-card shadow-(--e1)',
        active && 'ring-1 ring-(--text-secondary)',
      )}
    >
      {open !== undefined && (
        <div ref={controlsRef} className="absolute top-3 right-3 z-20 flex items-center gap-1.5">
          {versionLabel !== undefined && (
            <span className="rounded-(--radius-control) border border-border/70 bg-card/95 px-2 py-1 text-caption text-content-secondary tabular-nums shadow-(--e1)">
              {versionLabel}
            </span>
          )}
          <IconTooltip
            label={openLabel}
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
      <div className={INLINE_HTML_FRAME_CLS}>
        {srcdoc === null && files.text.isPending ? (
          <div className="h-full w-full animate-pulse bg-(--surface-1)" />
        ) : srcdoc === null ? (
          <div className="h-full w-full bg-(--surface-1)" />
        ) : keepAlive !== null ? (
          <div
            ref={slotRef}
            data-testid="chat-artifact-html-slot"
            className="h-full w-full bg-canvas"
          />
        ) : (
          <iframe
            ref={frameRef}
            title={displayFileName}
            sandbox={FRAME_SANDBOX}
            srcDoc={srcdoc}
            data-testid="chat-artifact-html-frame"
            className="block h-full w-full border-0 bg-canvas"
          />
        )}
      </div>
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

function ChatImageComparisonGrid({ items }: { items: readonly { name: string; key: string }[] }) {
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

export function ChatImageComparison({
  items,
}: {
  items: readonly { name: string; key: string }[];
}) {
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const getItems = useCallback(
    () => itemsRef.current.filter((item) => mediaKindOf(item) !== null),
    [],
  );
  return (
    <MediaGalleryScope mode="fallback" getItems={getItems}>
      <ChatImageComparisonGrid items={items} />
    </MediaGalleryScope>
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
  const openFile = useContext(OpenFileContext);
  const { search } = useLocation();
  const active = artifactTargetOf(new URLSearchParams(search))?.key === attachmentKey;
  return (
    <AttachmentFileCard
      name={name}
      attachmentKey={attachmentKey}
      active={active}
      openFile={openFile}
      forceHtml
      buttonTestId="chat-prototype-entry"
      titleTestId="chat-prototype-title"
      metaTestId="chat-artifact-meta"
    />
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
  const inlineHtmlKey = useContext(InlineHtmlKeyContext);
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
    return inlineHtmlKey === attachmentKey ? (
      <HtmlInlinePreview
        name={name}
        attachmentKey={attachmentKey}
        active={active}
        openFile={openFile}
      />
    ) : (
      <HtmlPrototypeCard
        name={name}
        attachmentKey={attachmentKey}
        active={active}
        openFile={openFile}
      />
    );
  }
  return (
    <AttachmentFileCard
      name={name}
      attachmentKey={attachmentKey}
      active={active}
      openFile={openFile}
      buttonTestId="chat-artifact-card"
      titleTestId="chat-artifact-title"
      metaTestId="chat-artifact-meta"
    />
  );
}
