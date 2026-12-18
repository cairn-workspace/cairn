import { attachmentExtOf, isVideoExt } from '@cairn/shared';
import { cn } from 'cn';
import { ArrowUpRight, Globe, Maximize2 } from 'lucide-react';
import { useCallback, useContext, useMemo, useRef, useState } from 'react';
import { useLocation } from 'react-router';
import { useArtifactOf } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { artifactTargetOf } from '../board/artifact/artifact-route.js';
import { MediaGalleryScope } from '../board/artifact/media-gallery.js';
import { PdfCover } from '../board/artifact/viewers/pdf-viewer.js';
import { FRAME_SANDBOX, withPreviewCsp } from '../board/design/srcdoc.js';
import { useAttachmentFiles } from '../board/file-data.js';
import { attachmentUrl, mediaKindOf, OpenFileContext } from '../board/file-pane.js';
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

const INLINE_HTML_HEIGHT = 560;

export function isVideoAttachmentKey(key: string, name = ''): boolean {
  return isVideoExt(attachmentDisplayExt(key, name));
}

function PrototypeCardButton({
  title,
  subtitle,
  active,
  wrapperTestId,
  buttonTestId,
  onOpen,
}: {
  title: string;
  subtitle: string;
  active: boolean;
  wrapperTestId?: string;
  buttonTestId: string;
  onOpen: (() => void) | undefined;
}) {
  const button = (
    <Button
      variant="ghost"
      data-testid={buttonTestId}
      data-active={active || undefined}
      disabled={onOpen === undefined}
      onClick={onOpen}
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
          {title}
        </span>
        <span className="truncate text-caption text-content-secondary">{subtitle}</span>
      </span>
      <ArrowUpRight aria-hidden="true" className="size-4 flex-none text-content-secondary" />
    </Button>
  );
  if (wrapperTestId === undefined) return button;
  return (
    <div data-testid={wrapperTestId} data-active={active || undefined}>
      {button}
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
  const { t } = useI18n();
  const { live } = useLiveData();
  const artifact = useArtifactOf(attachmentIdFromKey(attachmentKey), live).data;
  const displayFileName = artifact?.fileName ?? name;
  const targetName = ensureHtmlFileName(displayFileName, attachmentKey);
  const subtitle =
    artifact != null && artifact.versionSeq > 1
      ? `${t('交互原型 · 在面板预览')} · ${t('第 {n} 版', { n: artifact.versionSeq })}`
      : t('交互原型 · 在面板预览');
  return (
    <PrototypeCardButton
      title={stripExt(displayFileName)}
      subtitle={subtitle}
      active={active}
      wrapperTestId="chat-artifact-html"
      buttonTestId="chat-artifact-html-open"
      onOpen={
        openFile === undefined
          ? undefined
          : () => openFile({ name: targetName, key: attachmentKey })
      }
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
  openFile: ((target: { name: string; key: string }) => void) | undefined;
}) {
  const { t } = useI18n();
  const { live } = useLiveData();
  const artifact = useArtifactOf(attachmentIdFromKey(attachmentKey), live).data;
  const displayFileName = artifact?.fileName ?? name;
  const targetName = ensureHtmlFileName(displayFileName, attachmentKey);
  const open =
    openFile === undefined ? undefined : () => openFile({ name: targetName, key: attachmentKey });
  const files = useAttachmentFiles(attachmentKey, { name: displayFileName });
  const fetchedHtml = files.text.data;
  const srcdoc = useMemo(
    () => (fetchedHtml === undefined ? null : withPreviewCsp(fetchedHtml)),
    [fetchedHtml],
  );

  if (files.text.isError) {
    return (
      <ArtifactCard
        name={displayFileName}
        attachmentKey={attachmentKey}
        active={active}
        onOpen={open}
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
      <div className="w-full" style={{ height: INLINE_HTML_HEIGHT }}>
        {srcdoc === null && files.text.isPending ? (
          <div className="h-full w-full animate-pulse bg-(--surface-1)" />
        ) : srcdoc === null ? (
          <div className="h-full w-full bg-(--surface-1)" />
        ) : (
          <iframe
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
  const { t } = useI18n();
  const { live } = useLiveData();
  const openFile = useContext(OpenFileContext);
  const { search } = useLocation();
  const artifact = useArtifactOf(attachmentIdFromKey(attachmentKey), live).data;
  const displayTitle = stripExt(artifact?.fileName ?? name);
  const targetName = ensureHtmlFileName(artifact?.fileName ?? name, attachmentKey);
  const active = artifactTargetOf(new URLSearchParams(search))?.key === attachmentKey;
  return (
    <PrototypeCardButton
      title={displayTitle}
      subtitle={t('交互原型 · 在面板预览')}
      active={active}
      buttonTestId="chat-prototype-entry"
      onOpen={
        openFile === undefined
          ? undefined
          : () => openFile({ name: targetName, key: attachmentKey })
      }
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
