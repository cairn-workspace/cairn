import { type DesignViewport, designPagePath } from '@cairn/shared';
import { Code, FileWarning, Globe, Monitor, RotateCw, Smartphone, Tablet } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { ApiError } from '../../api/client.js';
import { useDesignPageHtml } from '../../api/hooks.js';
import { useLiveData } from '../../api/provider.js';
import { EmptyState } from '../../components/empty-state.js';
import { DelayedArtifactFrame } from '../../components/loading-frames.js';
import { KeyedMenuItem } from '../../components/menu-keys.js';
import { SegmentedRadio } from '../../components/segmented.js';
import { Button } from '../../components/ui/button.js';
import { useI18n } from '../../i18n/provider.js';
import {
  designSrcdoc,
  FRAME_SANDBOX,
  handlePreviewOpenLinkMessage,
  withPreviewCsp,
} from '../design/srcdoc.js';
import { deliverableHref } from '../made-files.js';
import { useArtifactEscape, useArtifactPanelControl } from './artifact-panel.js';
import {
  ArtifactToolbar,
  OldVersionBar,
  TOOL_BUTTON,
  VersionHistory,
  versionLabel,
} from './artifact-toolbar.js';
import { deckSrcdoc, isSlideDeck, useSlideDeck } from './slide-deck.js';
import { useArtifactVersions } from './use-artifact-versions.js';
import { DECK_KEYS, DeckPager, useFullscreen } from './viewers/deck-pager.js';
import { TextViewer } from './viewers/text-viewer.js';

const VIEWPORT_LABEL: Record<DesignViewport, string> = {
  desktop: '桌面',
  tablet: '平板',
  mobile: '手机',
};

const VIEWPORT_WIDTH: Record<DesignViewport, string> = {
  desktop: 'w-full',
  tablet: 'w-[768px] max-w-full',
  mobile: 'w-[390px] max-w-full',
};

const VIEWPORT_ICON: Record<DesignViewport, typeof Monitor> = {
  desktop: Monitor,
  tablet: Tablet,
  mobile: Smartphone,
};

const VIEWPORT_OPTIONS = (['desktop', 'tablet', 'mobile'] as const).map((value) => {
  const Icon = VIEWPORT_ICON[value];
  return {
    value,
    ariaLabel: VIEWPORT_LABEL[value],
    icon: <Icon aria-hidden className="size-4" />,
    testId: `design-viewport-${value}`,
  };
});

export function pagePreviewSrcdoc(html: string, deck: boolean): string {
  const guarded = withPreviewCsp(html);
  return deck ? deckSrcdoc(guarded) : designSrcdoc(guarded);
}

export function PageArtifact({
  scopeKey,
  fileName,
  openedVersionId,
}: {
  scopeKey: string;
  fileName: string;
  openedVersionId: string | null;
}) {
  const { t } = useI18n();
  const { live } = useLiveData();
  const versions = useArtifactVersions(scopeKey, fileName, openedVersionId);
  const { page, shown, viewingOld } = versions;
  const { active: panelActive } = useArtifactPanelControl();
  const [viewport, setViewport] = useState<DesignViewport>('desktop');
  const [source, setSource] = useState(false);
  const [reloads, setReloads] = useState(0);
  const [historyOpen, setHistoryOpen] = useState(false);
  const htmlQ = useDesignPageHtml(shown?.id ?? null);
  const missing =
    htmlQ.error instanceof ApiError && (htmlQ.error.status === 404 || htmlQ.error.status === 410);
  const emptyHtml = htmlQ.data !== undefined && htmlQ.data.trim() === '';
  const deckLike = useMemo(() => htmlQ.data !== undefined && isSlideDeck(htmlQ.data), [htmlQ.data]);
  const srcdoc = useMemo(
    () => (htmlQ.data === undefined ? null : pagePreviewSrcdoc(htmlQ.data, deckLike)),
    [htmlQ.data, deckLike],
  );
  const frameRef = useRef<HTMLIFrameElement | null>(null);
  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      handlePreviewOpenLinkMessage(event, frameRef.current?.contentWindow);
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, []);
  const slides = useSlideDeck(frameRef, `${shown?.id ?? ''}:${reloads}`);
  const { slide, step: stepSlide } = slides;
  const deck = deckLike && slides.count !== 0;

  useArtifactEscape(panelActive && historyOpen, () => setHistoryOpen(false));

  const [deckShell, setDeckShell] = useState<HTMLDivElement | null>(null);
  const presenting = useFullscreen(deckShell);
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

  if (versions.pagesPending) return <DelayedArtifactFrame testId="design-loading" mode="canvas" />;
  if (page === undefined || shown === undefined) {
    return (
      <EmptyState
        testId="design-missing"
        icon={FileWarning}
        title={t('这一版的文件已不存在')}
        className="mt-[12vh]"
      />
    );
  }

  const frameViewport: DesignViewport = deck ? 'desktop' : viewport;
  const pageHref = live ? designPagePath(shown.id) : deliverableHref(shown.attachmentId);

  return (
    <>
      <ArtifactToolbar
        name={fileName}
        menu={
          <KeyedMenuItem
            shortcut="B"
            data-testid="artifact-open-browser"
            render={<a href={pageHref} target="_blank" rel="noopener noreferrer" />}
          >
            <Globe aria-hidden />
            {t('在浏览器打开')}
          </KeyedMenuItem>
        }
        controls={
          <>
            {!source && !deck && (
              <SegmentedRadio
                value={viewport}
                onChange={setViewport}
                options={VIEWPORT_OPTIONS}
                label={t('设备尺寸')}
                className="max-sm:hidden"
              />
            )}
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={source ? t('预览') : t('源码')}
              aria-pressed={source}
              data-testid="design-source-toggle"
              className={TOOL_BUTTON}
              onClick={() => setSource((prev) => !prev)}
            >
              <Code aria-hidden className="size-4" />
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label={t('重新加载')}
              data-testid="design-reload"
              className={TOOL_BUTTON}
              onClick={() => setReloads((n) => n + 1)}
            >
              <RotateCw aria-hidden className="size-4" />
            </Button>
          </>
        }
        comments={null}
        history={{ open: historyOpen, toggle: () => setHistoryOpen((open) => !open) }}
      />
      {viewingOld && (
        <OldVersionBar
          shown={shown}
          current={page.current}
          readOnly
          restoring={false}
          onRestore={() => {}}
          onCurrent={versions.showCurrent}
        />
      )}
      <div className="relative flex min-h-0 flex-1">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col">
          {missing ? (
            <EmptyState
              testId="design-missing"
              icon={FileWarning}
              title={t('这一版的文件已不存在')}
              className="mt-[12vh]"
            />
          ) : htmlQ.isError ? (
            <EmptyState
              testId="design-error"
              icon={FileWarning}
              title={t('网页未能加载')}
              description={t('请检查网络后重试。')}
              action={{ label: t('重试'), onClick: () => void htmlQ.refetch() }}
              className="mt-[12vh]"
            />
          ) : srcdoc === null || htmlQ.data === undefined ? (
            <DelayedArtifactFrame testId="design-loading" mode="canvas" />
          ) : source ? (
            <div data-testid="design-source" className="min-h-0 flex-1 overflow-auto">
              <TextViewer name={fileName} text={htmlQ.data} />
            </div>
          ) : emptyHtml ? (
            <EmptyState
              testId="design-empty"
              icon={FileWarning}
              title={t('这个网页文件是空的')}
              className="mt-[12vh]"
            />
          ) : (
            <div
              ref={setDeckShell}
              tabIndex={-1}
              data-testid={deck ? 'artifact-slides' : undefined}
              data-current={deck && slides.shown !== null ? slides.shown + 1 : undefined}
              className="relative flex min-h-0 flex-1 flex-col items-center justify-center overflow-auto bg-(--surface-1) p-3 outline-none"
            >
              {deck ? (
                <div
                  data-testid="design-stage"
                  className="relative aspect-video w-full max-h-full max-w-full overflow-hidden rounded-(--radius-control) border border-line bg-(--page-preview)"
                >
                  <iframe
                    key={`${shown.id}:${reloads}`}
                    ref={frameRef}
                    data-testid="design-frame"
                    srcDoc={srcdoc}
                    sandbox={FRAME_SANDBOX}
                    title={`${fileName} · ${versionLabel(shown, t)}`}
                    className="h-full w-full bg-(--page-preview)"
                  />
                </div>
              ) : (
                <iframe
                  key={`${shown.id}:${reloads}`}
                  ref={frameRef}
                  data-testid="design-frame"
                  srcDoc={srcdoc}
                  sandbox={FRAME_SANDBOX}
                  title={`${fileName} · ${versionLabel(shown, t)}`}
                  className={`h-full min-h-0 flex-1 rounded-(--radius-control) border border-line bg-(--page-preview) ${VIEWPORT_WIDTH[frameViewport]}`}
                />
              )}
              {deck && slides.count !== null && (
                <DeckPager
                  current={slides.shown ?? slide}
                  count={slides.count}
                  presenting={presenting}
                  shell={deckShell}
                  onGo={slides.go}
                />
              )}
            </div>
          )}
        </div>
        {historyOpen && (
          <VersionHistory
            versions={versions.versions}
            currentId={page.current.id}
            shownId={shown.id}
            onPick={versions.pick}
            onClose={() => setHistoryOpen(false)}
          />
        )}
      </div>
    </>
  );
}
