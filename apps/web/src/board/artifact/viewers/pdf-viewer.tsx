import type { ArtifactRect } from '@cairn/shared';
import { FileWarning } from 'lucide-react';
import type { PDFDocumentProxy, PDFPageProxy } from 'pdfjs-dist';
import { type CSSProperties, useEffect, useRef, useState } from 'react';
import { EmptyState } from '../../../components/empty-state.js';
import { Button } from '../../../components/ui/button.js';
import { Skeleton } from '../../../components/ui/skeleton.js';
import { useI18n } from '../../../i18n/provider.js';
import { isEditableTarget } from '../../../keymap/keymap.js';
import { DECK_KEYS, DeckPager, useFullscreen } from './deck-pager.js';
import { useFileBytes } from './use-file-bytes.js';
import { MIN_ZOOM, usePinchZoom, type Zoom } from './zoom.js';

type PdfJs = typeof import('pdfjs-dist');

const CSS_UNITS = 96 / 72;
const PAGE_GAP = 16;
const MAX_PAGES = 300;
const RASTER_SETTLE_MS = 150;
const MAX_CANVAS_PIXELS = 2 ** 25;

export function rasterRatio(viewport: { width: number; height: number }, ratio: number): number {
  const cap = Math.sqrt(MAX_CANVAS_PIXELS / Math.max(1, viewport.width * viewport.height));
  return Math.min(ratio, cap);
}

const BASE_RASTER_PIXELS = 2 ** 21;
const DETAIL_RASTER_PIXELS = 2 ** 23;

export function detailNeeded(viewport: { width: number; height: number }, ratio: number): boolean {
  return rasterRatio(viewport, ratio) < ratio;
}

export function baseRatio(viewport: { width: number; height: number }, ratio: number): number {
  const cap = Math.sqrt(BASE_RASTER_PIXELS / Math.max(1, viewport.width * viewport.height));
  return Math.min(ratio, cap);
}

export function detailRect(
  viewport: { width: number; height: number },
  visible: { x: number; y: number; width: number; height: number },
  ratio: number,
): { x: number; y: number; width: number; height: number } {
  const visiblePixels = Math.max(1, visible.width * visible.height * ratio * ratio);
  const maxLinear = Math.sqrt(DETAIL_RASTER_PIXELS / visiblePixels);
  const overflow = Math.min(1, Math.max(0, (maxLinear - 1) / 2));
  const growX = visible.width * overflow;
  const growY = visible.height * overflow;
  const x = Math.max(0, visible.x - growX);
  const y = Math.max(0, visible.y - growY);
  const maxX = Math.min(viewport.width, visible.x + visible.width + growX);
  const maxY = Math.min(viewport.height, visible.y + visible.height + growY);
  return { x, y, width: Math.max(1, maxX - x), height: Math.max(1, maxY - y) };
}

function useSettled(value: number, delayMs: number): number {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    if (value === settled) return;
    const timer = window.setTimeout(() => setSettled(value), delayMs);
    return () => window.clearTimeout(timer);
  }, [value, settled, delayMs]);
  return settled;
}

let pdfjsModule: Promise<PdfJs> | null = null;

function loadPdfJs(): Promise<PdfJs> {
  pdfjsModule ??= Promise.all([
    import('pdfjs-dist'),
    import('pdfjs-dist/build/pdf.worker.min.mjs?url'),
  ]).then(
    ([lib, worker]) => {
      lib.GlobalWorkerOptions.workerSrc = worker.default;
      return lib;
    },
    (error: unknown) => {
      pdfjsModule = null;
      throw error;
    },
  );
  return pdfjsModule;
}

interface PageSize {
  width: number;
  height: number;
}

interface Opened {
  pdfjs: PdfJs;
  doc: PDFDocumentProxy;
  sizes: PageSize[];
}

function useOpenedPdf(bytes: ArrayBuffer | undefined, retryKey = 0) {
  const [state, setState] = useState<{ opened: Opened | null; failed: boolean }>({
    opened: null,
    failed: false,
  });
  useEffect(() => {
    if (bytes === undefined || retryKey < 0) return;
    let live = true;
    let loading: ReturnType<PdfJs['getDocument']> | null = null;
    setState({ opened: null, failed: false });
    void (async () => {
      try {
        const pdfjs = await loadPdfJs();
        if (!live) return;
        loading = pdfjs.getDocument({ data: new Uint8Array(bytes.slice(0)) });
        const doc = await loading.promise;
        const count = Math.min(doc.numPages, MAX_PAGES);
        const pages = await Promise.all(
          Array.from({ length: count }, (_, index) => doc.getPage(index + 1)),
        );
        const sizes = pages.map((page) => {
          const viewport = page.getViewport({ scale: 1 });
          return { width: viewport.width, height: viewport.height };
        });
        if (live) setState({ opened: { pdfjs, doc, sizes }, failed: false });
      } catch {
        if (live) setState({ opened: null, failed: true });
      }
    })();
    return () => {
      live = false;
      void loading?.destroy();
    };
  }, [bytes, retryKey]);
  return state;
}

export function PdfCover({
  src,
  width,
  onPages,
}: {
  src: string;
  width: number;
  onPages: (pages: number) => void;
}) {
  const bytes = useFileBytes(src).data;
  const { opened } = useOpenedPdf(bytes);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  useEffect(() => {
    if (opened !== null) onPages(opened.doc.numPages);
  }, [opened, onPages]);
  useEffect(() => {
    const canvas = canvasRef.current;
    if (opened === null || canvas === null) return;
    let task: ReturnType<PDFPageProxy['render']> | null = null;
    let live = true;
    void opened.doc.getPage(1).then((page) => {
      if (!live) return;
      const base = page.getViewport({ scale: 1 });
      const ratio = window.devicePixelRatio || 1;
      const viewport = page.getViewport({ scale: (width / base.width) * ratio });
      canvas.width = Math.floor(viewport.width);
      canvas.height = Math.floor(viewport.height);
      task = page.render({ canvas, viewport });
      task.promise.catch(() => undefined);
    });
    return () => {
      live = false;
      task?.cancel();
    };
  }, [opened, width]);
  return (
    <canvas
      ref={canvasRef}
      data-testid="chat-artifact-cover"
      aria-hidden
      className="block h-auto w-full bg-(--page-preview)"
    />
  );
}

interface PdfWord {
  page: number;
  rect: ArtifactRect;
  text: string;
}

const MATCH_CHARS = 40;

function plainCjk(text: string): string {
  return text.replace(/[\u2E80-\u2FDF]/g, (glyph) => glyph.normalize('NFKC')).replace(/\s+/g, ' ');
}

function bare(text: string): string {
  return text.replace(/\s+/g, '');
}

async function pdfWords(doc: PDFDocumentProxy): Promise<PdfWord[]> {
  const { Util } = await loadPdfJs();
  const words: PdfWord[] = [];
  for (let number = 1; number <= Math.min(doc.numPages, MAX_PAGES); number++) {
    const page = await doc.getPage(number);
    const viewport = page.getViewport({ scale: 1 });
    const content = await page.getTextContent();
    for (const item of content.items) {
      if (!('str' in item) || item.str === '') continue;
      const [, , c = 0, d = 0, e = 0, f = 0] = Util.transform(viewport.transform, item.transform);
      const height = Math.hypot(c, d);
      words.push({
        page: number,
        text: plainCjk(item.hasEOL ? `${item.str} ` : item.str),
        rect: {
          x: e / viewport.width,
          y: (f - height) / viewport.height,
          width: item.width / viewport.width,
          height: height / viewport.height,
        },
      });
    }
  }
  return words;
}

function textIn(words: readonly PdfWord[], page: number | undefined, rect: ArtifactRect): string {
  const pad = rect.width === 0 && rect.height === 0 ? 0.015 : 0;
  return words
    .filter((word) => {
      const cx = word.rect.x + word.rect.width / 2;
      const cy = word.rect.y + word.rect.height / 2;
      return (
        word.page === page &&
        cx >= rect.x - pad &&
        cx <= rect.x + rect.width + pad &&
        cy >= rect.y - pad &&
        cy <= rect.y + rect.height + pad
      );
    })
    .map((word) => word.text)
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
}

function findText(
  words: readonly PdfWord[],
  text: string,
): { page: number; rect: ArtifactRect } | null {
  const needle = bare(plainCjk(text)).slice(0, MATCH_CHARS);
  if (needle === '') return null;
  const pages = new Set(words.map((word) => word.page));
  for (const page of pages) {
    const onPage = words.filter((word) => word.page === page && bare(word.text) !== '');
    const joined = onPage.map((word) => bare(word.text)).join('');
    const at = joined.indexOf(needle);
    if (at === -1) continue;
    let offset = 0;
    const hit = onPage.filter((word) => {
      const start = offset;
      offset += bare(word.text).length;
      return offset > at && start < at + needle.length;
    });
    const left = Math.min(...hit.map((word) => word.rect.x));
    const top = Math.min(...hit.map((word) => word.rect.y));
    const right = Math.max(...hit.map((word) => word.rect.x + word.rect.width));
    const bottom = Math.max(...hit.map((word) => word.rect.y + word.rect.height));
    return { page, rect: { x: left, y: top, width: right - left, height: bottom - top } };
  }
  return null;
}

function useBox() {
  const [element, ref] = useState<HTMLDivElement | null>(null);
  const [box, setBox] = useState({ width: 0, height: 0 });
  useEffect(() => {
    if (element === null) return;
    const observer = new ResizeObserver(([entry]) => {
      if (entry !== undefined)
        setBox({ width: entry.contentRect.width, height: entry.contentRect.height });
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, [element]);
  return { element, ref, ...box };
}

export interface PdfPosition {
  current: number;
  count: number;
}

export interface PageWindow {
  first: number;
  last: number;
  current: number;
}

export function pageWindow(
  sizes: readonly PageSize[],
  scale: number,
  view: { top: number; height: number; atEnd: boolean },
): PageWindow {
  const from = view.top - view.height;
  const to = view.top + view.height * 2;
  const line = view.top + view.height / 3;
  let top = PAGE_GAP;
  let first = -1;
  let last = -1;
  let current = 0;
  sizes.forEach((size, index) => {
    const height = size.height * scale * CSS_UNITS;
    if (top <= line) current = index;
    if (top <= to && top + height >= from) {
      if (first === -1) first = index;
      last = index;
    }
    top += height + PAGE_GAP;
  });
  return { first, last, current: view.atEnd ? sizes.length - 1 : current };
}

function sameWindow(a: PageWindow, b: PageWindow): boolean {
  return a.first === b.first && a.last === b.last && a.current === b.current;
}

function usePageWindow(
  stage: HTMLElement | null,
  sizes: readonly PageSize[],
  scale: number,
  onPosition: ((position: PdfPosition | null) => void) | undefined,
): PageWindow {
  const [shown, setShown] = useState<PageWindow>({ first: 0, last: 0, current: 0 });
  useEffect(() => {
    if (stage === null) return;
    let frame = 0;
    const measure = () => {
      frame = 0;
      const next = pageWindow(sizes, scale, {
        top: stage.scrollTop,
        height: stage.clientHeight,
        atEnd: stage.scrollTop + stage.clientHeight >= stage.scrollHeight - 2,
      });
      setShown((prev) => (sameWindow(prev, next) ? prev : next));
    };
    const schedule = () => {
      if (frame === 0) frame = requestAnimationFrame(measure);
    };
    schedule();
    stage.addEventListener('scroll', schedule, { passive: true });
    const observer = new ResizeObserver(schedule);
    observer.observe(stage);
    return () => {
      cancelAnimationFrame(frame);
      stage.removeEventListener('scroll', schedule);
      observer.disconnect();
    };
  }, [stage, sizes, scale]);
  const count = sizes.length;
  useEffect(() => {
    if (onPosition === undefined || count < 2) return;
    onPosition({ current: shown.current + 1, count });
  }, [shown.current, count, onPosition]);
  useEffect(() => {
    if (onPosition === undefined || count < 2) return;
    return () => onPosition(null);
  }, [count, onPosition]);
  return shown;
}

export function isDeck(sizes: readonly PageSize[]): boolean {
  return sizes.length > 1 && sizes.every((size) => size.width > size.height);
}

function deckFitScale(size: PageSize, box: { width: number; height: number }): number {
  return Math.max(
    0.1,
    Math.min(
      (box.width - PAGE_GAP * 2) / (size.width * CSS_UNITS),
      (box.height - PAGE_GAP * 2) / (size.height * CSS_UNITS),
    ),
  );
}

export function pdfFitScale(sizes: readonly PageSize[], width: number): number {
  const widest = Math.max(1, ...sizes.map((size) => size.width));
  return Math.max(0.1, (width - PAGE_GAP * 2) / (widest * CSS_UNITS));
}

export function PdfViewer({
  src,
  zoom,
  onFitScale,
  onChange,
  onPosition,
  onDownload,
}: {
  src: string;
  zoom: Zoom;
  onFitScale: (scale: number) => void;
  onChange: (next: Zoom) => void;
  onPosition?: (position: PdfPosition | null) => void;
  onDownload?: () => void;
}) {
  const { t } = useI18n();
  const [retryCount, setRetryCount] = useState(0);
  const bytesQ = useFileBytes(src);
  const { opened, failed } = useOpenedPdf(bytesQ.data, retryCount);
  const { element, ref, width } = useBox();
  const [content, setContent] = useState<HTMLDivElement | null>(null);
  const deck = opened !== null && isDeck(opened.sizes);
  const fit = opened === null || width === 0 || deck ? 1 : pdfFitScale(opened.sizes, width);
  useEffect(() => {
    if (!deck) onFitScale(fit);
  }, [deck, fit, onFitScale]);
  const scale = zoom === 'fit' ? fit : zoom;
  usePinchZoom({ stage: deck ? null : element, content, scale, onChange });
  if (bytesQ.isError || failed)
    return (
      <EmptyState
        testId="artifact-pdf-error"
        icon={FileWarning}
        title={t('PDF 未能打开，请下载查看')}
        className="mt-[12vh]"
        action={
          onDownload !== undefined
            ? { label: t('下载'), testId: 'artifact-pdf-download', onClick: onDownload }
            : undefined
        }
        secondaryAction={{
          label: t('重试'),
          testId: 'artifact-pdf-retry',
          onClick: () => {
            setRetryCount((n) => n + 1);
            void bytesQ.refetch();
          },
        }}
      />
    );
  if (opened !== null && deck)
    return (
      <PdfDeck
        opened={opened}
        zoom={zoom}
        onFitScale={onFitScale}
        onChange={onChange}
        onPosition={onPosition}
      />
    );
  return (
    <div
      ref={ref}
      data-testid="artifact-pdf"
      data-pages={opened?.doc.numPages}
      className="min-h-0 flex-1 overflow-auto overscroll-contain bg-(--surface-1)"
    >
      {opened === null ? (
        <Skeleton
          data-testid="artifact-pdf-loading"
          className="mx-auto my-4 aspect-[1/1.414] w-full max-w-2xl rounded-none"
        />
      ) : (
        <PdfPages
          opened={opened}
          scale={scale}
          stage={element}
          onContent={setContent}
          onPosition={onPosition}
        />
      )}
    </div>
  );
}

function PdfPages({
  opened,
  scale,
  stage,
  onContent,
  onPosition,
}: {
  opened: Opened;
  scale: number;
  stage: HTMLElement | null;
  onContent: (content: HTMLDivElement | null) => void;
  onPosition: ((position: PdfPosition | null) => void) | undefined;
}) {
  const { t } = useI18n();
  const settledScale = useSettled(scale, RASTER_SETTLE_MS);
  const shown = usePageWindow(stage, opened.sizes, scale, onPosition);
  return (
    <div ref={onContent} className="flex w-max min-w-full flex-col items-center gap-4 p-4">
      {opened.sizes.map((size, index) => (
        <PdfPage
          key={index}
          pdfjs={opened.pdfjs}
          doc={opened.doc}
          number={index + 1}
          size={size}
          scale={scale}
          settledScale={settledScale}
          near={index >= shown.first && index <= shown.last}
          stage={stage}
        />
      ))}
      {opened.doc.numPages > MAX_PAGES && (
        <p className="m-0 text-ui text-content-secondary">
          {t('只显示前 {n} 页，下载查看全部', { n: MAX_PAGES })}
        </p>
      )}
    </div>
  );
}

function PdfPage({
  pdfjs,
  doc,
  number,
  size,
  scale,
  settledScale,
  near,
  stage = null,
  textLayer = true,
}: {
  pdfjs: PdfJs;
  doc: PDFDocumentProxy;
  number: number;
  size: PageSize;
  scale: number;
  settledScale: number;
  near: boolean;
  stage?: HTMLElement | null;
  textLayer?: boolean;
}) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const rasterRef = useRef<HTMLDivElement | null>(null);
  const detailRef = useRef<HTMLDivElement | null>(null);
  const textRef = useRef<HTMLDivElement | null>(null);
  const doneScale = useRef<number | null>(null);
  const doneDetail = useRef<{
    scale: number;
    x: number;
    y: number;
    width: number;
    height: number;
  } | null>(null);
  const [drawn, setDrawn] = useState(false);
  const cssScale = scale * CSS_UNITS;
  const rasterScale = settledScale * CSS_UNITS;
  const moving = scale !== settledScale;
  const [viewTick, setViewTick] = useState(0);
  const dpr = typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1;
  const detailCapable =
    stage != null &&
    detailNeeded({ width: size.width * rasterScale, height: size.height * rasterScale }, dpr);
  useEffect(() => {
    if (stage == null || !detailCapable || !near) return;
    let timer = 0;
    const bump = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => setViewTick((tick) => tick + 1), RASTER_SETTLE_MS);
    };
    stage.addEventListener('scroll', bump, { passive: true });
    const observer = new ResizeObserver(bump);
    observer.observe(stage);
    return () => {
      window.clearTimeout(timer);
      stage.removeEventListener('scroll', bump);
      observer.disconnect();
    };
  }, [stage, detailCapable, near]);
  useEffect(() => {
    const raster = rasterRef.current;
    const text = textRef.current;
    if (!near || moving || raster === null || text === null) return;
    let live = true;
    let task: ReturnType<PDFPageProxy['render']> | null = null;
    let words: InstanceType<PdfJs['TextLayer']> | null = null;
    void doc.getPage(number).then(async (page) => {
      if (!live) return;
      const viewport = page.getViewport({ scale: rasterScale });
      const dpr = window.devicePixelRatio || 1;
      if (detailNeeded(viewport, dpr)) {
        const base = baseRatio(viewport, dpr);
        const baseWidth = Math.floor(viewport.width * base);
        if ((raster.querySelector('canvas')?.width ?? 0) !== baseWidth) {
          const buffer = document.createElement('canvas');
          buffer.className = 'block size-full';
          buffer.width = baseWidth;
          buffer.height = Math.floor(viewport.height * base);
          task = page.render({ canvas: buffer, viewport, transform: [base, 0, 0, base, 0, 0] });
          try {
            await task.promise;
          } catch {
            return;
          }
          if (!live) return;
          raster.replaceChildren(buffer);
          doneScale.current = null;
          setDrawn(true);
        }
      } else {
        if (doneScale.current === rasterScale) return;
        const ratio = rasterRatio(viewport, dpr);
        const buffer = document.createElement('canvas');
        buffer.className = 'block size-full';
        buffer.width = Math.floor(viewport.width * ratio);
        buffer.height = Math.floor(viewport.height * ratio);
        task = page.render({
          canvas: buffer,
          viewport,
          ...(ratio === 1 ? {} : { transform: [ratio, 0, 0, ratio, 0, 0] }),
        });
        try {
          await task.promise;
        } catch {
          return;
        }
        if (!live) return;
        raster.replaceChildren(buffer);
        detailRef.current?.replaceChildren();
        doneDetail.current = null;
        setDrawn(true);
        doneScale.current = rasterScale;
      }
      if (textLayer && text.firstChild === null) {
        const layer = document.createElement('div');
        layer.className = 'textLayer';
        words = new pdfjs.TextLayer({
          textContentSource: page.streamTextContent(),
          container: layer,
          viewport,
        });
        try {
          await words.render();
        } catch {
          return;
        }
        if (!live) return;
        text.replaceChildren(layer);
      }
    });
    return () => {
      live = false;
      task?.cancel();
      words?.cancel();
    };
  }, [pdfjs, doc, number, rasterScale, textLayer, near, moving]);
  useEffect(() => {
    const detail = detailRef.current;
    const root = rootRef.current;
    if (detail === null || root === null) return;
    if (!near || moving || stage === null) {
      return;
    }
    let live = true;
    let task: ReturnType<PDFPageProxy['render']> | null = null;
    void doc.getPage(number).then(async (page) => {
      if (!live) return;
      const viewport = page.getViewport({ scale: rasterScale });
      const dpr = window.devicePixelRatio || 1;
      if (!detailNeeded(viewport, dpr)) {
        detail.replaceChildren();
        doneDetail.current = null;
        return;
      }
      const pageBox = root.getBoundingClientRect();
      const stageBox = stage.getBoundingClientRect();
      const left = Math.max(pageBox.left, stageBox.left);
      const top = Math.max(pageBox.top, stageBox.top);
      const right = Math.min(pageBox.right, stageBox.right);
      const bottom = Math.min(pageBox.bottom, stageBox.bottom);
      if (right <= left || bottom <= top || pageBox.width === 0 || pageBox.height === 0) return;
      const visible = {
        x: ((left - pageBox.left) / pageBox.width) * viewport.width,
        y: ((top - pageBox.top) / pageBox.height) * viewport.height,
        width: ((right - left) / pageBox.width) * viewport.width,
        height: ((bottom - top) / pageBox.height) * viewport.height,
      };
      const rect = detailRect(viewport, visible, dpr);
      const prev = doneDetail.current;
      if (
        prev !== null &&
        prev.scale === rasterScale &&
        Math.abs(prev.x - rect.x) < 1 &&
        Math.abs(prev.y - rect.y) < 1 &&
        Math.abs(prev.width - rect.width) < 1 &&
        Math.abs(prev.height - rect.height) < 1
      )
        return;
      const ratioCap = Math.sqrt(DETAIL_RASTER_PIXELS / Math.max(1, rect.width * rect.height));
      const ratio = Math.min(dpr, ratioCap);
      const canvas = document.createElement('canvas');
      canvas.className = 'absolute';
      canvas.width = Math.floor(rect.width * ratio);
      canvas.height = Math.floor(rect.height * ratio);
      canvas.style.left = `${(rect.x / viewport.width) * 100}%`;
      canvas.style.top = `${(rect.y / viewport.height) * 100}%`;
      canvas.style.width = `${(rect.width / viewport.width) * 100}%`;
      canvas.style.height = `${(rect.height / viewport.height) * 100}%`;
      task = page.render({
        canvas,
        viewport,
        transform: [ratio, 0, 0, ratio, -rect.x * ratio, -rect.y * ratio],
      });
      try {
        await task.promise;
      } catch {
        return;
      }
      if (!live) return;
      detail.replaceChildren(canvas);
      doneDetail.current = { scale: rasterScale, ...rect };
      setDrawn(true);
    });
    return () => {
      live = false;
      task?.cancel();
    };
  }, [doc, number, rasterScale, near, moving, stage, viewTick]);
  const style = {
    width: size.width * cssScale,
    height: size.height * cssScale,
    '--scale-factor': cssScale,
    '--total-scale-factor': cssScale,
    '--scale-round-x': '1px',
    '--scale-round-y': '1px',
  } as CSSProperties;
  return (
    <div
      ref={rootRef}
      data-testid="artifact-pdf-page"
      data-page={number}
      style={style}
      className="relative flex-none bg-(--page-preview) shadow-(--e1)"
    >
      <div ref={rasterRef} className="absolute inset-0" />
      <div ref={detailRef} className="absolute inset-0" />
      <div ref={textRef} hidden={moving} className="absolute inset-0" />
      {!drawn && <Skeleton className="absolute inset-0 rounded-none" />}
    </div>
  );
}

function PdfDeck({
  opened,
  zoom,
  onFitScale,
  onChange,
  onPosition,
}: {
  opened: Opened;
  zoom: Zoom;
  onFitScale: (scale: number) => void;
  onChange: (next: Zoom) => void;
  onPosition: ((position: PdfPosition | null) => void) | undefined;
}) {
  const { t } = useI18n();
  const count = opened.sizes.length;
  const [current, setCurrent] = useState(0);
  const stage = useBox();
  const [deckShell, setDeckShell] = useState<HTMLDivElement | null>(null);
  const [content, setContent] = useState<HTMLDivElement | null>(null);
  const presenting = useFullscreen(deckShell);
  const size = opened.sizes[current] ?? opened.sizes[0] ?? { width: 4, height: 3 };
  const fit = stage.width === 0 ? MIN_ZOOM : deckFitScale(size, stage);
  useEffect(() => onFitScale(fit), [fit, onFitScale]);
  const scale = zoom === 'fit' ? fit : zoom;
  const settledScale = useSettled(scale, RASTER_SETTLE_MS);
  usePinchZoom({ stage: stage.element, content, scale, onChange });
  useEffect(() => {
    if (count < 2 || onPosition === undefined) return;
    onPosition({ current: current + 1, count });
    return () => onPosition(null);
  }, [current, count, onPosition]);
  const go = (next: number) => setCurrent(Math.min(count - 1, Math.max(0, next)));
  const [root, setRoot] = useState<HTMLDivElement | null>(null);
  useEffect(() => {
    if (root === null) return;
    const onKeyDown = (event: globalThis.KeyboardEvent) => {
      if (isEditableTarget(event.target)) return;
      const step = DECK_KEYS[event.key];
      if (step === undefined) return;
      event.preventDefault();
      setCurrent((at) => Math.min(count - 1, Math.max(0, at + step)));
    };
    root.addEventListener('keydown', onKeyDown);
    return () => root.removeEventListener('keydown', onKeyDown);
  }, [root, count]);
  return (
    <div
      ref={setRoot}
      data-testid="artifact-pdf"
      data-pages={opened.doc.numPages}
      data-layout="deck"
      className="flex min-h-0 flex-1 bg-(--surface-1)"
    >
      <nav
        aria-label={t('幻灯片')}
        className="flex w-36 flex-none flex-col gap-2 overflow-y-auto overscroll-contain border-r border-border p-3 max-[760px]:hidden"
      >
        {opened.sizes.map((thumb, index) => (
          <Button
            key={index}
            variant="ghost"
            data-testid="artifact-deck-thumb"
            aria-current={index === current ? 'true' : undefined}
            aria-label={t('第 {n} 页', { n: index + 1 })}
            onClick={() => go(index)}
            className={`h-auto flex-none items-start justify-start gap-1.5 p-1 text-ui text-content-secondary tabular-nums ${index === current ? 'bg-(--hover-1) text-foreground' : ''}`}
          >
            <span className="w-3 flex-none text-right">{index + 1}</span>
            <PdfPage
              pdfjs={opened.pdfjs}
              doc={opened.doc}
              number={index + 1}
              size={thumb}
              scale={96 / (thumb.width * CSS_UNITS)}
              settledScale={96 / (thumb.width * CSS_UNITS)}
              near
              textLayer={false}
            />
          </Button>
        ))}
      </nav>
      <div
        ref={setDeckShell}
        tabIndex={-1}
        className={`relative flex min-h-0 min-w-0 flex-1 outline-none ${presenting ? 'bg-(--lightbox-scrim)' : ''}`}
      >
        <div
          ref={stage.ref}
          data-testid="artifact-deck-stage"
          data-current={current + 1}
          className="flex min-h-0 min-w-0 flex-1 overflow-auto overscroll-contain p-4"
        >
          <div ref={setContent} className="m-auto flex-none">
            <PdfPage
              key={current}
              pdfjs={opened.pdfjs}
              doc={opened.doc}
              number={current + 1}
              size={size}
              scale={scale}
              settledScale={settledScale}
              near
              stage={stage.element}
            />
          </div>
        </div>
        <DeckPager
          current={current}
          count={count}
          presenting={presenting}
          shell={deckShell}
          onGo={go}
        />
      </div>
    </div>
  );
}
