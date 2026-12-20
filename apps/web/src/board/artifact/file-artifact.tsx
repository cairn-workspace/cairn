import {
  type ArtifactOfAttachment,
  artifactKindOf,
  artifactScopeOf,
  attachmentExtOf,
  panelEditable,
} from '@cairn/shared';
import { Check, Copy, Download, FileText, Globe, Image } from 'lucide-react';
import { type ReactNode, useCallback, useContext, useMemo, useRef, useState } from 'react';
import { useTodo } from '../../api/hooks.js';
import { useLiveData } from '../../api/provider.js';
import { WorkspaceFileProblem } from '../../api/workspace-file.js';
import { CopyIconButton } from '../../components/copy-icon-button.js';
import { EmptyState } from '../../components/empty-state.js';
import { IconTooltip } from '../../components/icon-tooltip.js';
import { KeyedMenuItem } from '../../components/menu-keys.js';
import { QueryBoundary } from '../../components/query-state.js';
import { Button } from '../../components/ui/button.js';
import { DiagramView, diagramPng } from '../../detail/mermaid-block.js';
import { useI18n } from '../../i18n/provider.js';
import { DocumentPreviewUnavailable, useAttachmentFiles } from '../file-data.js';
import { downloadFile, type FileTarget, mediaKindOf, OpenFileContext } from '../file-pane.js';
import { MadeFiles } from '../made-files.js';
import { useArtifactEscape, useArtifactPanelControl } from './artifact-panel-control.js';
import { artifactKey } from './artifact-route.js';
import { ArtifactToolbar, OldVersionBar, TOOL_BUTTON, VersionHistory } from './artifact-toolbar.js';
import type { EditSession } from './edit-session.js';
import {
  type InlineArtifactMeta,
  isInlineArtifactKey,
  useInlineArtifact,
} from './inline-artifact.js';
import { MediaGalleryScope } from './media-gallery.js';
import { useInitialPreviewTheme, useSyncPreviewIframeTheme } from './preview-theme-sync.js';
import { deckSrcdoc, isSlideDeck, useSlideDeck } from './slide-deck.js';
import { designSrcdoc, withPreviewCsp } from './srcdoc.js';
import { useArtifactVersions, useSaveArtifactVersion } from './use-artifact-versions.js';
import { useEditSession } from './use-edit-session.js';
import { AudioViewer } from './viewers/audio-viewer.js';
import { BinaryViewer } from './viewers/binary-viewer.js';
import { HtmlPreviewStage } from './viewers/deck-pager.js';
import { DiagramEditor } from './viewers/diagram-editor.js';
import { DocumentPreviewViewer } from './viewers/document-preview-viewer.js';
import { DocxViewer } from './viewers/docx-viewer.js';
import { FileNotice } from './viewers/file-notice.js';
import { MarkdownViewer } from './viewers/markdown-viewer.js';
import { type PdfPosition, PdfViewer } from './viewers/pdf-viewer.js';
import { SheetViewer } from './viewers/sheet-viewer.js';
import { SvgViewer } from './viewers/svg-viewer.js';
import { TextViewer } from './viewers/text-viewer.js';
import { VideoViewer } from './viewers/video-viewer.js';
import { OPEN_VIEW_MODE, type ViewMode, ViewModeSwitch } from './viewers/view-mode.js';
import { WhiteboardViewer } from './viewers/whiteboard-viewer.js';
import { useZoomShortcuts, type Zoom, ZoomControl } from './viewers/zoom.js';
import { ZoomImage } from './viewers/zoom-image.js';

const INLINE_KINDS = new Set(['image', 'svg', 'video', 'audio', 'pdf']);
const SOURCE_KINDS = new Set(['sheet', 'diagram', 'whiteboard', 'page']);

export function FileArtifact({
  target,
  artifact,
}: {
  target: FileTarget;
  artifact: ArtifactOfAttachment | null;
}) {
  const { t } = useI18n();
  const inlineMeta = useInlineArtifact(target.key);
  if (artifact === null) {
    if (isInlineArtifactKey(target.key) && inlineMeta === null) {
      return (
        <EmptyState
          testId="artifact-inline-missing"
          icon={FileText}
          title={t('文档已关闭')}
          description={t('请回到对话里重新打开这篇内容。')}
          className="mt-[10vh]"
        />
      );
    }
    return <FileView fileKey={target.key} name={target.name} inlineMeta={inlineMeta} />;
  }
  return <VersionedFile target={target} artifact={artifact} inlineMeta={inlineMeta} />;
}

function VersionedFile({
  target,
  artifact,
  inlineMeta,
}: {
  target: FileTarget;
  artifact: ArtifactOfAttachment;
  inlineMeta: InlineArtifactMeta | null;
}) {
  const { live } = useLiveData();
  const { active: panelActive } = useArtifactPanelControl();
  const scopeKey = artifactScopeOf(artifact);
  const versions = useArtifactVersions(scopeKey, artifact.fileName, artifact.versionId);
  const [historyOpen, setHistoryOpen] = useState(false);
  const closeHistory = useCallback(() => setHistoryOpen(false), []);
  useArtifactEscape(panelActive && historyOpen, closeHistory);
  const { shown, page } = versions;
  const saver = useSaveArtifactVersion(scopeKey, artifact.fileName);
  const todoQ = useTodo(artifact.todoId, live && artifact.todoId !== '');
  const writable = panelEditable(artifact.fileName) && live && todoQ.data?.archivedAt == null;
  const liveFileKey =
    shown === undefined ? target.key : artifactKey(shown.attachmentId, artifact.fileName);
  const board = useEditSession({
    editable: writable && !versions.viewingOld,
    liveKey: liveFileKey,
    shown,
    saver,
  });
  const restoreShown = () => {
    if (shown === undefined) return;
    saver
      .post({ restoredFromVersionId: shown.id })
      .then((version) => saver.landed(version))
      .then(versions.showCurrent, () => undefined);
  };
  return (
    <FileView
      key={board.viewKey}
      fileKey={board.fileKey}
      name={artifact.fileName}
      inlineMeta={versions.viewingOld ? null : inlineMeta}
      editSession={board.session}
      history={{ open: historyOpen, toggle: () => setHistoryOpen((open) => !open) }}
      banner={
        versions.viewingOld && shown !== undefined && page !== undefined ? (
          <OldVersionBar
            shown={shown}
            current={page.current}
            readOnly={!writable}
            restoring={saver.busy}
            onRestore={restoreShown}
            onCurrent={versions.showCurrent}
          />
        ) : null
      }
      aside={
        historyOpen && shown !== undefined && page !== undefined ? (
          <VersionHistory
            versions={versions.versions}
            currentId={page.current.id}
            shownId={shown.id}
            onPick={versions.pick}
            onClose={() => setHistoryOpen(false)}
          />
        ) : null
      }
    />
  );
}

function ReportMadeFiles({ deliverables }: { deliverables: InlineArtifactMeta['deliverables'] }) {
  const openFile = useContext(OpenFileContext);
  return (
    <MadeFiles
      deliverables={deliverables}
      {...(openFile === undefined
        ? {}
        : {
            onOpen: (item) =>
              openFile({ name: item.name, key: artifactKey(item.attachmentId, item.name) }),
          })}
    />
  );
}

function ReportDocumentHeader({ meta }: { meta: InlineArtifactMeta }) {
  const { t } = useI18n();
  const stage = meta.stage ?? null;
  const when = meta.when ?? null;
  const deliverablesRef = useRef(meta.deliverables);
  deliverablesRef.current = meta.deliverables;
  const getMediaDeliverables = useCallback(
    () =>
      (deliverablesRef.current?.items ?? []).flatMap((item) => {
        const target = { name: item.name, key: artifactKey(item.attachmentId, item.name) };
        return mediaKindOf(target) !== null ? [target] : [];
      }),
    [],
  );
  return (
    <header className="mb-7 border-b border-border pb-6">
      <p
        data-testid="research-report-meta"
        className="m-0 flex items-center gap-1.5 text-ui text-content-secondary"
      >
        <FileText aria-hidden="true" className="size-4 flex-none" />
        <span>{meta.label ?? t('调研报告')}</span>
        {stage !== null && (
          <>
            <span aria-hidden="true">·</span>
            <span>{stage}</span>
          </>
        )}
        {when !== null && (
          <>
            <span aria-hidden="true">·</span>
            <span className="tabular-nums">{when}</span>
          </>
        )}
      </p>
      <h2 className="mt-3 m-0 voice-title text-title text-foreground">{meta.title}</h2>
      <MediaGalleryScope mode="fallback" getItems={getMediaDeliverables}>
        <ReportMadeFiles deliverables={meta.deliverables} />
      </MediaGalleryScope>
    </header>
  );
}

function UnversionedHtmlView({
  html,
  name,
  active,
}: {
  html: string;
  name: string;
  active: boolean;
}) {
  const { t } = useI18n();
  const deckLike = isSlideDeck(html);
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  const initialTheme = useInitialPreviewTheme();
  useSyncPreviewIframeTheme(frameRef);
  const slides = useSlideDeck(frameRef, name);
  const deck = deckLike && slides.count !== 0;
  const srcdoc = useMemo(() => {
    const guarded = withPreviewCsp(html);
    return deckLike ? deckSrcdoc(guarded) : designSrcdoc(guarded, initialTheme);
  }, [deckLike, html, initialTheme]);
  if (html.trim() === '') {
    return (
      <EmptyState
        testId={active ? 'artifact-html-empty' : undefined}
        icon={FileText}
        title={t('这个网页文件是空的')}
        className="mt-[12vh]"
      />
    );
  }
  return (
    <HtmlPreviewStage
      deck={deck}
      slides={slides}
      frameRef={frameRef}
      srcdoc={srcdoc}
      title={name}
      shellTestId={active ? 'artifact-html-preview' : undefined}
      frameTestId={active ? 'design-frame' : undefined}
      shellClassName={
        deck
          ? 'relative flex min-h-0 flex-1 flex-col items-center justify-center overflow-auto bg-(--surface-1) p-3 outline-none'
          : 'relative flex min-h-0 flex-1 flex-col bg-(--surface-1) outline-none'
      }
      pageFrameClassName="h-full min-h-0 w-full flex-1 bg-(--page-preview)"
    />
  );
}

function FileView({
  fileKey,
  name,
  inlineMeta = null,
  history = null,
  editSession = null,
  banner = null,
  aside = null,
}: {
  fileKey: string;
  name: string;
  inlineMeta?: InlineArtifactMeta | null;
  history?: { open: boolean; toggle: () => void } | null;
  editSession?: EditSession | null;
  banner?: ReactNode;
  aside?: ReactNode;
}) {
  const { t } = useI18n();
  const files = useAttachmentFiles(fileKey, {
    size: true,
    name,
    ...(inlineMeta !== null ? { fallbackText: inlineMeta.markdown } : {}),
  });
  const { kind, src, downloadHref, readsText, readsDocument, size } = files;
  const textQ = files.text;
  const inlineExt = `.${attachmentExtOf(fileKey)}`;
  const documentQ = files.document;
  const downloadName =
    inlineMeta === null
      ? name.slice(name.lastIndexOf('/') + 1)
      : name.toLowerCase().endsWith(inlineExt)
        ? name
        : `${inlineMeta.title}${inlineExt}`;
  const toolbarName =
    inlineMeta === null
      ? name
      : inlineMeta.title.toLowerCase().endsWith(inlineExt)
        ? inlineMeta.title
        : `${inlineMeta.title}${inlineExt}`;
  const download = () => downloadFile(downloadHref, downloadName);
  const artifactKind = artifactKindOf(name);
  const { active: panelActive } = useArtifactPanelControl();
  const [mode, setMode] = useState<ViewMode>(OPEN_VIEW_MODE);
  const [zoom, setZoom] = useState<Zoom>('fit');
  const [fitScale, setFitScale] = useState(1);
  const [pdfPosition, setPdfPosition] = useState<PdfPosition | null>(null);
  const [drawnDiagram, setDrawnDiagram] = useState<HTMLElement | null>(null);
  const [diagramDraft, setDiagramDraft] = useState<string | null>(null);
  const editingDiagram = artifactKind === 'diagram' && mode === 'source' && editSession !== null;
  const zoomSupported =
    kind === 'image' ||
    kind === 'pdf' ||
    (kind === 'svg' && mode === 'preview') ||
    (artifactKind === 'diagram' && (mode === 'preview' || editingDiagram));
  useZoomShortcuts({
    active: panelActive && zoomSupported,
    scale: zoom === 'fit' ? fitScale : zoom,
    onChange: setZoom,
  });
  const text = readsText ? textQ.data : undefined;
  const withText = (render: (value: string) => ReactNode) =>
    textQ.error instanceof WorkspaceFileProblem ? (
      <FileNotice
        notice={textQ.error.notice}
        onDownload={download}
        onRetry={() => void textQ.refetch()}
      />
    ) : (
      <QueryBoundary
        query={textQ}
        isEmpty={false}
        errorWins
        empty={null}
        loadingLabel={t('正在加载文件')}
        errorTitle={t('文件未能加载')}
        className="px-2"
      >
        {render(text ?? '')}
      </QueryBoundary>
    );
  const binary = <BinaryViewer size={size} onDownload={download} />;
  const source = withText((value) => <TextViewer name={fileKey} text={value} />);
  const extracted =
    readsDocument && !(documentQ.error instanceof DocumentPreviewUnavailable) ? (
      <QueryBoundary
        query={documentQ}
        isEmpty={false}
        errorWins
        empty={null}
        loadingLabel={t('正在加载文件')}
        errorTitle={t('文件未能加载')}
        className="px-2"
      >
        {documentQ.data !== undefined && (
          <DocumentPreviewViewer preview={documentQ.data} size={size} />
        )}
      </QueryBoundary>
    ) : (
      binary
    );
  const body = editingDiagram ? (
    withText((value) => (
      <DiagramEditor
        text={value}
        session={editSession}
        zoom={zoom}
        onFitScale={setFitScale}
        onZoomChange={setZoom}
        onDrawn={setDrawnDiagram}
        onDraft={setDiagramDraft}
      />
    ))
  ) : SOURCE_KINDS.has(artifactKind) && mode === 'source' ? (
    source
  ) : artifactKind === 'page' ? (
    withText((value) => <UnversionedHtmlView html={value} name={name} active={panelActive} />)
  ) : artifactKind === 'sheet' ? (
    withText((value) => <SheetViewer name={name} text={value} />)
  ) : artifactKind === 'diagram' ? (
    withText((value) => (
      <DiagramView
        text={value}
        source={<TextViewer name={fileKey} text={value} />}
        zoom={zoom}
        onFitScale={setFitScale}
        onZoomChange={setZoom}
        onDrawn={setDrawnDiagram}
      />
    ))
  ) : artifactKind === 'whiteboard' ? (
    withText((value) => (
      <WhiteboardViewer text={value} session={editSession} onDownload={download} />
    ))
  ) : artifactKind === 'code' && kind === 'text' ? (
    source
  ) : kind === 'markdown' && mode === 'preview' ? (
    withText((value) => (
      <div
        data-testid="artifact-markdown"
        className="artifact-markdown flex min-h-0 flex-1 flex-col"
      >
        <MarkdownViewer
          text={value}
          mode={mode}
          header={inlineMeta !== null ? <ReportDocumentHeader meta={inlineMeta} /> : undefined}
          docTestId={inlineMeta !== null ? 'research-report-doc' : undefined}
          docClassName={
            inlineMeta !== null ? 'report-doc font-sans break-words text-foreground' : undefined
          }
        />
      </div>
    ))
  ) : kind === 'pdf' ? (
    <PdfViewer
      src={src}
      zoom={zoom}
      onFitScale={setFitScale}
      onChange={setZoom}
      onPosition={setPdfPosition}
      onDownload={download}
    />
  ) : artifactKind === 'docx' ? (
    <DocxViewer src={src} fallback={extracted} />
  ) : kind === 'markdown' ? (
    withText((value) => <MarkdownViewer text={value} mode={mode} />)
  ) : kind === 'text' ? (
    source
  ) : kind === 'svg' ? (
    mode === 'source' ? (
      withText((value) => (
        <SvgViewer name={name} src={src} mode="source" source={value} onDownload={download} />
      ))
    ) : (
      <ZoomImage
        name={name}
        src={src}
        zoom={zoom}
        onFitScale={setFitScale}
        onChange={setZoom}
        onDownload={download}
      />
    )
  ) : kind === 'image' ? (
    <ZoomImage
      name={name}
      src={src}
      zoom={zoom}
      onFitScale={setFitScale}
      onChange={setZoom}
      onDownload={download}
    />
  ) : kind === 'video' ? (
    <VideoViewer name={name} src={src} onDownload={download} />
  ) : kind === 'audio' ? (
    <AudioViewer name={name} src={src} onDownload={download} />
  ) : kind === 'document' ? (
    extracted
  ) : (
    binary
  );
  const controls = (
    <>
      {zoomSupported && <ZoomControl zoom={zoom} fitScale={fitScale} onChange={setZoom} />}
      {kind === 'pdf' && pdfPosition !== null && (
        <span
          data-testid="artifact-pdf-position"
          className="px-1 text-ui whitespace-nowrap text-content-secondary tabular-nums @max-[360px]:hidden"
        >
          {pdfPosition.current} / {pdfPosition.count}
        </span>
      )}
      {(kind === 'markdown' || kind === 'svg' || SOURCE_KINDS.has(artifactKind)) && (
        <ViewModeSwitch value={mode} onChange={setMode} />
      )}
      {drawnDiagram !== null && (
        <CopyIconButton
          png={() => diagramPng(drawnDiagram)}
          label={t('复制图片')}
          copiedLabel={t('已复制')}
          side="bottom"
          size="icon-sm"
          testId="artifact-copy-image"
          replaceClassName
          className={`${TOOL_BUTTON} w-7 px-0`}
          icons={{
            copy: <Image aria-hidden className="size-4" />,
            copied: <Check aria-hidden className="size-4" />,
          }}
        />
      )}
      {readsText && (
        <CopyIconButton
          text={diagramDraft ?? text ?? ''}
          label={
            artifactKind === 'diagram'
              ? t('复制源码')
              : kind === 'markdown' && mode === 'preview'
                ? t('复制为 Markdown')
                : t('复制')
          }
          copiedLabel={t('已复制')}
          side="bottom"
          size="icon-sm"
          testId="artifact-copy"
          disabled={text === undefined}
          replaceClassName
          className={`${TOOL_BUTTON} w-7 px-0`}
          icons={{
            copy: <Copy aria-hidden className="size-4" />,
            copied: <Check aria-hidden className="size-4" />,
          }}
        />
      )}
    </>
  );
  return (
    <>
      <ArtifactToolbar
        name={toolbarName}
        menu={
          <>
            <KeyedMenuItem
              shortcut="D"
              data-testid="artifact-download"
              render={<a href={downloadHref} download={downloadName} />}
            >
              <Download aria-hidden />
              {t('下载')}
            </KeyedMenuItem>
            {INLINE_KINDS.has(kind) && (
              <KeyedMenuItem
                shortcut="B"
                data-testid="artifact-open-browser"
                render={<a href={src} target="_blank" rel="noopener noreferrer" />}
              >
                <Globe aria-hidden />
                {t('在浏览器打开')}
              </KeyedMenuItem>
            )}
          </>
        }
        controls={controls}
        history={history}
        exportMenu={
          <IconTooltip
            label={t('下载')}
            side="bottom"
            trigger={
              <Button
                variant="ghost"
                size="icon-sm"
                data-testid="artifact-download-button"
                aria-label={t('下载')}
                className={`${TOOL_BUTTON} w-7 px-0${drawnDiagram === null ? '' : ' @max-[362px]:hidden'}`}
                render={<a href={downloadHref} download={downloadName} />}
              />
            }
          >
            <Download aria-hidden className="size-4" />
          </IconTooltip>
        }
      />
      {banner}
      <div className="relative flex min-h-0 flex-1">
        <div
          data-testid={panelActive ? 'artifact-body' : undefined}
          data-kind={kind}
          className="relative flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
        >
          {body}
        </div>
        {aside}
      </div>
    </>
  );
}
