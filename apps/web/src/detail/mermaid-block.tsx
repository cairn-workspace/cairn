import { type DesignPageRecord, replyDiagramFileName } from '@cairn/shared';
import { cn } from 'cn';
import type * as PeleLazy from 'pele/lazy';
import { type ReactNode, type RefObject, useContext, useEffect, useRef, useState } from 'react';
import { useDesignPages } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { artifactKey } from '../board/artifact/artifact-route.js';
import { ArtifactScopeContext } from '../board/artifact/artifact-scope.js';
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

type Direction = 'fit-width' | 'as-written';

const DIRECTION_OPTIONS: Readonly<Record<Direction, PeleLazy.RenderOptions>> = {
  'fit-width': {},
  'as-written': { autoDirection: false },
};

interface Drawing {
  live: boolean;
  mounted: PeleLazy.Mounted | null;
  settle: (result: Outcome) => void;
}

async function draw(
  element: HTMLElement,
  text: string,
  direction: Direction,
  drawing: Drawing,
): Promise<void> {
  let pele: Pele | null = null;
  try {
    pele = await loadPele();
    const type = drawnType(pele, text);
    if (type === null) return drawing.settle('unsupported');
    await pele.load(type);
    if (!drawing.live) return;
    const loaded = pele;
    drawing.mounted = loaded.mount(element, text, {
      ...DIRECTION_OPTIONS[direction],
      zoom: false,
      onRender: () => drawing.settle('drawn'),
      onError: (error) => drawing.settle(failureOf(loaded, error)),
    });
  } catch (error) {
    drawing.settle(failureOf(pele, error));
  }
}

function useDiagram(text: string, direction: Direction) {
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
    void draw(element, text, direction, drawing);
    return () => {
      drawing.live = false;
      drawing.mounted?.destroy();
      element.replaceChildren();
    };
  }, [text, direction]);
  return { host, outcome: outcome !== null && outcome.text === text ? outcome.result : null };
}

export interface DiagramProblem {
  failure: Failure;
  line: number | null;
  detail: string | null;
}

function problemOf(pele: Pele | null, error: unknown): DiagramProblem {
  const failure = failureOf(pele, error);
  if (pele === null || !(error instanceof pele.PeleError))
    return { failure, line: null, detail: null };
  return { failure, line: error.line > 0 ? error.line : null, detail: error.message };
}

interface LiveDrawing {
  drawn: boolean;
  renders: number;
  problem: DiagramProblem | null;
}

function useLiveDiagram(text: string, onGood: (source: string) => void) {
  const host = useRef<HTMLDivElement>(null);
  const mounted = useRef<PeleLazy.Mounted | null>(null);
  const requested = useRef(text);
  const good = useRef(onGood);
  good.current = onGood;
  const [state, setState] = useState<LiveDrawing>({ drawn: false, renders: 0, problem: null });
  useEffect(() => {
    const element = host.current;
    return () => {
      mounted.current?.destroy();
      mounted.current = null;
      element?.replaceChildren();
    };
  }, []);
  useEffect(() => {
    const element = host.current;
    if (element === null) return;
    let current = true;
    const fail = (problem: DiagramProblem) => {
      if (current) setState((prior) => ({ ...prior, problem }));
    };
    void (async () => {
      let pele: Pele | null = null;
      try {
        pele = await loadPele();
        const type = drawnType(pele, text);
        if (type === null) return fail({ failure: 'unsupported', line: null, detail: null });
        await pele.load(type);
        if (!current) return;
        requested.current = text;
        if (mounted.current !== null) return mounted.current.update(text);
        const loaded = pele;
        mounted.current = loaded.mount(element, text, {
          ...DIRECTION_OPTIONS['as-written'],
          zoom: false,
          onRender: () => {
            good.current(requested.current);
            setState((prior) => ({ drawn: true, renders: prior.renders + 1, problem: null }));
          },
          onError: (error) =>
            setState((prior) => ({ ...prior, problem: problemOf(loaded, error) })),
        });
      } catch (error) {
        fail(problemOf(pele, error));
      }
    })();
    return () => {
      current = false;
    };
  }, [text]);
  return { host, ...state };
}

const PNG_SCALE = 2;
const PNG_MARGIN = 16;

const PELE_PROPERTIES = [
  '--pele-bg',
  '--pele-fg',
  '--pele-muted',
  '--pele-line',
  '--pele-surface',
  '--pele-surface-alt',
  '--pele-border',
  '--pele-accent',
  '--pele-critical',
  '--pele-error',
  '--pele-font',
  '--pele-font-mono',
  '--pele-radius',
];

function lightDiagramLook(): { properties: [string, string][]; ground: string } {
  const probe = document.createElement('div');
  probe.className = 'light chat-md-diagram';
  probe.hidden = true;
  document.body.append(probe);
  const style = getComputedStyle(probe);
  const properties = PELE_PROPERTIES.map((name): [string, string] => [
    name,
    style.getPropertyValue(name).trim(),
  ]).filter(([, value]) => value !== '');
  const ground = style.getPropertyValue('--card').trim();
  probe.remove();
  return { properties, ground };
}

export async function diagramPng(diagram: HTMLElement): Promise<Blob> {
  const drawn = diagram.querySelector('svg');
  if (drawn === null) throw new Error('no drawn diagram');
  const { width, height } = drawn.viewBox.baseVal;
  const svg = drawn.cloneNode(true) as SVGSVGElement;
  const look = lightDiagramLook();
  for (const [name, value] of look.properties) svg.style.setProperty(name, value);
  svg.style.removeProperty('max-width');
  svg.setAttribute('width', String(width));
  svg.setAttribute('height', String(height));
  const image = new Image();
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(svg))}`;
  await image.decode();
  const canvas = document.createElement('canvas');
  canvas.width = Math.ceil((width + PNG_MARGIN * 2) * PNG_SCALE);
  canvas.height = Math.ceil((height + PNG_MARGIN * 2) * PNG_SCALE);
  const context = canvas.getContext('2d');
  if (context === null) throw new Error('no 2d canvas');
  context.fillStyle = look.ground;
  context.fillRect(0, 0, canvas.width, canvas.height);
  context.scale(PNG_SCALE, PNG_SCALE);
  context.drawImage(image, PNG_MARGIN, PNG_MARGIN, width, height);
  return new Promise((resolve, reject) =>
    canvas.toBlob(
      (blob) => (blob === null ? reject(new Error('diagram png is empty')) : resolve(blob)),
      'image/png',
    ),
  );
}

function openDiagramFullscreen(openFile: OpenFile, text: string, title: string): void {
  const key = inlineArtifactKey(replyDiagramFileName(text).replace(/\.mmd$/, ''), 'mmd');
  registerInlineArtifact(key, { title, markdown: text });
  openFile({ name: `${title}.mmd`, key }, null, undefined, { maximize: true });
}

function useDiagramFile(text: string, drawn: boolean): DesignPageRecord | null {
  const { live } = useLiveData();
  const scopeKey = useContext(ArtifactScopeContext);
  const pages = useDesignPages(scopeKey ?? '', live && drawn && scopeKey !== null);
  if (scopeKey === null) return null;
  const fileName = replyDiagramFileName(text);
  return pages.data?.pages.find((page) => page.fileName === fileName) ?? null;
}

export function MermaidBlock({ text, source }: { text: string; source: ReactNode }) {
  const { t } = useI18n();
  const openFile = useContext(OpenFileContext);
  const scopeKey = useContext(ArtifactScopeContext);
  const { host, outcome } = useDiagram(text, 'fit-width');
  const failure: Failure | null = outcome !== null && outcome !== 'drawn' ? outcome : null;
  const drawn = outcome === 'drawn';
  const file = useDiagramFile(text, drawn);
  const openDiagram = (open: OpenFile) => {
    if (file === null) return openDiagramFullscreen(open, text, t('图表'));
    open(
      { name: file.fileName, key: artifactKey(file.current.attachmentId, file.fileName) },
      scopeKey?.startsWith('thread:') === true ? scopeKey.slice('thread:'.length) : null,
      undefined,
      { maximize: true },
    );
  };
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
            testId={file === null ? 'md-mermaid-fullscreen' : 'md-mermaid-open'}
            label={file === null ? t('全屏') : t('打开')}
            onClick={() => openDiagram(openFile)}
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

interface DiagramStageProps {
  zoom?: Zoom;
  onFitScale?: ((scale: number) => void) | undefined;
  onZoomChange?: ((next: Zoom) => void) | undefined;
  onDrawn?: ((diagram: HTMLElement | null) => void) | undefined;
}

function DiagramStage({
  host,
  render,
  failure,
  source,
  hideHostProblem = false,
  zoom = 'fit',
  onFitScale,
  onZoomChange,
  onDrawn,
}: DiagramStageProps & {
  host: RefObject<HTMLDivElement | null>;
  render: number | null;
  failure: Failure | null;
  source: ReactNode;
  hideHostProblem?: boolean;
}) {
  const { t } = useI18n();
  const drawn = render !== null;
  useEffect(() => {
    onDrawn?.(drawn ? host.current : null);
    return () => onDrawn?.(null);
  }, [drawn, host, onDrawn]);
  const [stage, setStage] = useState<HTMLDivElement | null>(null);
  const [content, setContent] = useState<HTMLDivElement | null>(null);
  const [natural, setNatural] = useState<{ width: number; height: number } | null>(null);
  const [fitScale, setFitScale] = useState(1);
  const scale = zoom === 'fit' ? fitScale : zoom;
  const scaled = drawn && natural !== null && zoom !== 'fit';
  const applied = useRef(1);
  applied.current = scaled ? scale : 1;

  useEffect(() => {
    if (render === null || host.current === null) {
      setNatural(null);
      return;
    }
    const svg = host.current.querySelector('svg');
    if (svg === null) return;
    const rect = svg.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      setNatural({ width: rect.width / applied.current, height: rect.height / applied.current });
    }
  }, [render, host]);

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

  usePinchZoom({
    stage,
    content,
    scale,
    onChange: (next) => onZoomChange?.(next),
  });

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
          className={cn(
            'chat-md-diagram origin-top-left data-[pending]:invisible',
            hideHostProblem && '[&>.pele-error]:hidden',
          )}
          style={scaled ? { transform: `scale(${scale})`, width: natural.width } : undefined}
          {...(drawn ? {} : { 'data-pending': '' })}
        />
      </div>
      {failure !== null && source}
    </div>
  );
}

export function DiagramView({
  text,
  source,
  ...view
}: DiagramStageProps & { text: string; source: ReactNode }) {
  const { host, outcome } = useDiagram(text, 'as-written');
  const failure: Failure | null = outcome !== null && outcome !== 'drawn' ? outcome : null;
  return (
    <DiagramStage
      {...view}
      host={host}
      render={outcome === 'drawn' ? 0 : null}
      failure={failure}
      source={source}
    />
  );
}

export function LiveDiagramView({
  text,
  onGood,
  onProblem,
  ...view
}: DiagramStageProps & {
  text: string;
  onGood: (source: string) => void;
  onProblem: (problem: DiagramProblem | null) => void;
}) {
  const { host, drawn, renders, problem } = useLiveDiagram(text, onGood);
  useEffect(() => onProblem(problem), [onProblem, problem]);
  return (
    <DiagramStage
      {...view}
      host={host}
      render={drawn ? renders : null}
      failure={drawn || problem === null ? null : problem.failure}
      source={null}
      hideHostProblem
    />
  );
}
