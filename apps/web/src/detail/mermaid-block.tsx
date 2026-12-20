import { cn } from 'cn';
import type * as PeleLazy from 'pele/lazy';
import { type ReactNode, useContext, useEffect, useRef, useState } from 'react';
import { inlineArtifactKey, registerInlineArtifact } from '../board/artifact/inline-artifact.js';
import { MIN_ZOOM, usePinchZoom, type Zoom } from '../board/artifact/viewers/zoom.js';
import { type OpenFile, OpenFileContext } from '../board/file-pane.js';
import { useI18n } from '../i18n/provider.js';
import { FullscreenButton } from './fullscreen-button.js';

const DRAWN_TYPES = new Set(['flowchart', 'sequence', 'state']);

type Pele = typeof PeleLazy;
type Failure = 'unsupported' | 'syntax' | 'limit' | 'load';
type Outcome = 'drawn' | Failure;

let peleModule: Promise<Pele> | null = null;

function loadPele(): Promise<Pele> {
  peleModule ??= import('pele/lazy').catch((error: unknown) => {
    peleModule = null;
    throw error;
  });
  return peleModule;
}

function drawnType(pele: Pele, text: string): PeleLazy.DiagramType | null {
  try {
    const type = pele.detectType(text);
    return type !== null && DRAWN_TYPES.has(type) ? type : null;
  } catch {
    return null;
  }
}

function failureOf(pele: Pele | null, error: unknown): Failure {
  if (pele === null || !(error instanceof pele.PeleError)) return 'load';
  if (error.code === 'unsupported-diagram') return 'unsupported';
  if (error.code === 'limit') return 'limit';
  return 'syntax';
}

const FAILURE_NOTICE: Record<Failure, string> = {
  unsupported: '暂不支持这种图表，显示源码',
  syntax: '图表语法有误，显示源码',
  limit: '图表太大，显示源码',
  load: '图表未能加载，显示源码',
};

interface Drawing {
  live: boolean;
  mounted: PeleLazy.Mounted | null;
  settle: (result: Outcome) => void;
}

async function draw(element: HTMLElement, text: string, drawing: Drawing): Promise<void> {
  let pele: Pele | null = null;
  try {
    pele = await loadPele();
    const type = drawnType(pele, text);
    if (type === null) return drawing.settle('unsupported');
    await pele.load(type);
    if (!drawing.live) return;
    const loaded = pele;
    drawing.mounted = loaded.mount(element, text, {
      zoom: false,
      onRender: () => drawing.settle('drawn'),
      onError: (error) => drawing.settle(failureOf(loaded, error)),
    });
  } catch (error) {
    drawing.settle(failureOf(pele, error));
  }
}

function useDiagram(text: string) {
  const host = useRef<HTMLDivElement>(null);
  const [outcome, setOutcome] = useState<{ text: string; result: Outcome } | null>(null);
  useEffect(() => {
    const element = host.current;
    if (element === null) return;
    const drawing: Drawing = {
      live: true,
      mounted: null,
      settle: (result) => {
        if (drawing.live) setOutcome({ text, result });
      },
    };
    void draw(element, text, drawing);
    return () => {
      drawing.live = false;
      drawing.mounted?.destroy();
      element.replaceChildren();
    };
  }, [text]);
  return { host, outcome: outcome !== null && outcome.text === text ? outcome.result : null };
}

function diagramFileKey(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) hash = Math.imul(hash ^ text.charCodeAt(i), 0x01000193);
  return inlineArtifactKey(`diagram-${(hash >>> 0).toString(36)}`, 'mmd');
}

function openDiagramFullscreen(openFile: OpenFile, text: string, title: string): void {
  const key = diagramFileKey(text);
  registerInlineArtifact(key, { title, markdown: text });
  openFile({ name: `${title}.mmd`, key }, null, undefined, { maximize: true });
}

export function MermaidBlock({ text, source }: { text: string; source: ReactNode }) {
  const { t } = useI18n();
  const openFile = useContext(OpenFileContext);
  const { host, outcome } = useDiagram(text);
  const failure: Failure | null = outcome !== null && outcome !== 'drawn' ? outcome : null;
  const drawn = outcome === 'drawn';
  return (
    <div
      className={cn(
        'group/diagram relative flex min-w-0 flex-col gap-1.5',
        drawn && 'rounded-(--radius-card) border border-border bg-card dark:bg-background',
      )}
      data-testid="md-mermaid"
      data-state={failure ?? (drawn ? 'drawn' : 'pending')}
      aria-busy={outcome === null ? true : undefined}
    >
      <div
        ref={host}
        role="img"
        aria-label={t('图表')}
        hidden={failure !== null}
        className="chat-md-diagram w-(--container-reply-bubble) max-w-full overflow-x-auto overscroll-x-contain p-4 data-[pending]:invisible data-[pending]:absolute"
        data-testid="md-mermaid-diagram"
        {...(drawn ? {} : { 'data-pending': '' })}
      />
      {drawn && openFile !== undefined && (
        <div className="absolute top-3 right-3 z-10 opacity-0 group-focus-within/diagram:opacity-100 group-hover/diagram:opacity-100">
          <FullscreenButton
            testId="md-mermaid-fullscreen"
            onClick={() => openDiagramFullscreen(openFile, text, t('图表'))}
          />
        </div>
      )}
      {!drawn && source}
      {failure !== null && (
        <p className="m-0 text-ui text-(--text-secondary)" data-testid="md-mermaid-notice">
          {t(FAILURE_NOTICE[failure])}
        </p>
      )}
    </div>
  );
}

export function DiagramView({
  text,
  source,
  zoom = 'fit',
  onFitScale,
  onZoomChange,
}: {
  text: string;
  source: ReactNode;
  zoom?: Zoom;
  onFitScale?: (scale: number) => void;
  onZoomChange?: (next: Zoom) => void;
}) {
  const { t } = useI18n();
  const { host, outcome } = useDiagram(text);
  const failure: Failure | null = outcome !== null && outcome !== 'drawn' ? outcome : null;
  const drawn = outcome === 'drawn';
  const [stage, setStage] = useState<HTMLDivElement | null>(null);
  const [content, setContent] = useState<HTMLDivElement | null>(null);
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(null);
  const [fitScale, setFitScale] = useState(1);

  useEffect(() => {
    if (!drawn || host.current === null) {
      setNatural(null);
      return;
    }
    const svg = host.current.querySelector('svg');
    if (svg === null) return;
    const rect = svg.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      setNatural({ width: rect.width, height: rect.height });
    }
  }, [drawn, host]);

  useEffect(() => {
    if (stage === null || natural === null) return;
    const measure = () => {
      const next = Math.max(
        MIN_ZOOM,
        Math.min(
          1,
          (stage.clientWidth - 48) / natural.width,
          (stage.clientHeight - 48) / natural.height,
        ),
      );
      setFitScale(next);
      onFitScale?.(next);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(stage);
    return () => observer.disconnect();
  }, [stage, natural, onFitScale]);

  const scale = zoom === 'fit' ? fitScale : zoom;
  usePinchZoom({
    stage,
    content,
    scale,
    onChange: (next) => onZoomChange?.(next),
  });

  const scaled = drawn && natural !== null && zoom !== 'fit';
  return (
    <div
      ref={setStage}
      data-testid="artifact-diagram"
      data-state={failure ?? (drawn ? 'drawn' : 'pending')}
      className="relative flex min-h-0 flex-1 flex-col overflow-auto overscroll-contain"
    >
      {failure !== null && (
        <p
          data-testid="artifact-diagram-notice"
          role="status"
          className="m-0 flex-none border-b border-border bg-(--surface-1) px-4 py-2 text-ui text-content-secondary"
        >
          {t(FAILURE_NOTICE[failure])}
        </p>
      )}
      <div
        ref={setContent}
        className="m-auto flex-none p-6"
        style={
          scaled
            ? { width: natural.width * scale + 48, height: natural.height * scale + 48 }
            : undefined
        }
      >
        <div
          ref={host}
          role="img"
          aria-label={t('图表')}
          hidden={failure !== null}
          className="chat-md-diagram origin-top-left data-[pending]:invisible"
          style={scaled ? { transform: `scale(${scale})`, width: natural.width } : undefined}
          {...(drawn ? {} : { 'data-pending': '' })}
        />
      </div>
      {failure !== null && source}
    </div>
  );
}
