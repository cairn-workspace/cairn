import {
  type ArtifactNoteCreate,
  type ArtifactNoteRecord,
  type ArtifactNoteRoute,
  artifactScopeOf,
} from '@cairn/shared';
import { cn } from 'cn';
import { Check } from 'lucide-react';
import {
  type KeyboardEvent,
  type MouseEvent,
  type RefObject,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useArtifactNoteActions, useArtifactNotes } from '../../api/artifact-notes.js';
import { useArtifactOf, useTodo } from '../../api/hooks.js';
import { useLiveData } from '../../api/provider.js';
import { Button } from '../../components/ui/button.js';
import { Popover, PopoverContent } from '../../components/ui/popover.js';
import { Textarea } from '../../components/ui/textarea.js';
import { ComposerPrefillContext } from '../../coordinator/composer-prefill.js';
import { questionDraftKey, questionDraftStore } from '../../coordinator/question-drafts.js';
import { useShownQuestions } from '../../coordinator/question-pending.js';
import { attachmentIdFromKey } from '../../detail/attachment-chip.js';
import { useI18n } from '../../i18n/provider.js';
import type { TFunc } from '../../i18n/translate.js';
import { isImeComposing } from '../../lib/ime.js';
import { randomId } from '../../lib/random-id.js';
import { uploadMessageAttachments } from '../../overlay/attachment-paste.js';
import {
  type BridgeLocated,
  type BridgeRect,
  type BridgeTarget,
  COMMENT_BRIDGE_MESSAGES,
} from '../../vendor-open-design/comment-bridge.js';
import { requestPreviewSnapshot } from '../../vendor-open-design/snapshot-request.js';
import { type FileTarget, isStoredAttachmentKey } from '../file-pane.js';
import type { CommentToggle } from './artifact-toolbar.js';

export interface AnnotationFile {
  fileName: string;
  versionLabel: string | null;
  scopeKey: string;
}

export interface Annotation {
  on: boolean;
  file: AnnotationFile;
  exit: () => void;
}

type ArtifactNote = ArtifactNoteRecord;

function useFileNotes(file: AnnotationFile | null): ArtifactNote[] {
  const { live, teamId } = useLiveData();
  const all = useArtifactNotes(teamId, live && file !== null);
  return useMemo(
    () =>
      file === null
        ? []
        : all.filter((note) => note.fileName === file.fileName && note.scopeKey === file.scopeKey),
    [all, file],
  );
}

export function useAnnotationMode(file: AnnotationFile | null): {
  annotation: Annotation | null;
  toggle: CommentToggle | null;
} {
  const [on, setOn] = useState(false);
  const notes = useFileNotes(file);
  const exit = useCallback(() => setOn(false), []);
  if (file === null) return { annotation: null, toggle: null };
  return {
    annotation: { on, file, exit },
    toggle: {
      count: notes.filter((note) => note.status === 'draft').length,
      on,
      disabled: false,
      toggle: () => setOn((value) => !value),
    },
  };
}

export function useImageAnnotation(target: FileTarget | null): {
  annotation: Annotation | null;
  toggle: CommentToggle | null;
} {
  const { t } = useI18n();
  const { live } = useLiveData();
  const stored = target !== null && isStoredAttachmentKey(target.key);
  const artifactQ = useArtifactOf(stored ? attachmentIdFromKey(target.key) : '', live && stored);
  const artifact = stored ? (artifactQ.data ?? null) : null;
  const file = useMemo<AnnotationFile | null>(
    () =>
      artifact === null || artifact.kind !== 'image'
        ? null
        : {
            fileName: artifact.fileName,
            versionLabel: t('第 {n} 版', { n: artifact.versionSeq }),
            scopeKey: artifactScopeOf(artifact),
          },
    [artifact, t],
  );
  return useAnnotationMode(file);
}

const ROLE_WORD: Record<string, string> = {
  button: '按钮',
  a: '链接',
  input: '输入框',
  textarea: '输入框',
  select: '下拉框',
  img: '图片',
  svg: '图标',
  label: '标签',
  h1: '标题',
  h2: '标题',
  h3: '标题',
  h4: '标题',
  h5: '标题',
  h6: '标题',
};

function elementPhrase(target: Pick<BridgeTarget, 'label' | 'name' | 'text'>, t: TFunc): string {
  const role = t(ROLE_WORD[target.label] ?? '区块');
  const name = target.name !== '' ? target.name : target.text.slice(0, 24);
  return name === '' ? role : `${role}「${name}」`;
}

function shownInState(note: ArtifactNote, pageState: readonly string[]): boolean {
  if (note.anchor.kind !== 'element') return true;
  const [first] = note.anchor.state;
  return first === undefined || pageState.includes(first);
}

function stateValue(state: string): string {
  const split = state.indexOf('：');
  return split === -1 ? state : state.slice(split + 1);
}

function singleLine(text: string): string {
  return text.replace(/\s+/g, ' ').replace(/\[/g, '（').replace(/\]/g, '）').trim();
}

function noteLabel(note: ArtifactNote, t: TFunc): string {
  const parts = [
    t('批注 {n}', { n: note.n }),
    note.versionLabel === null ? note.fileName : `${note.fileName} ${note.versionLabel}`,
  ];
  if (note.anchor.kind === 'element') {
    if (note.anchor.state.length > 0) parts.push(note.anchor.state.join('，'));
    parts.push(elementPhrase(note.anchor, t));
  } else {
    parts.push(
      t('图上 {x}%, {y}%', {
        x: Math.round(note.anchor.x * 100),
        y: Math.round(note.anchor.y * 100),
      }),
    );
  }
  return singleLine(`${parts.join(' · ')}：${note.body}`);
}

function resolvedColor(variable: string, fallback: string): string {
  const probe = document.createElement('span');
  probe.style.color = `var(${variable}, ${fallback})`;
  document.body.appendChild(probe);
  const color = getComputedStyle(probe).color;
  probe.remove();
  return color || fallback;
}

function roundRect(ctx: CanvasRenderingContext2D, r: BridgeRect, radius: number): void {
  ctx.beginPath();
  ctx.roundRect(r.x, r.y, r.width, r.height, radius);
}

function drawPin(ctx: CanvasRenderingContext2D, cx: number, cy: number, n: number, s: number) {
  ctx.fillStyle = resolvedColor('--primary', '#2563eb');
  ctx.beginPath();
  ctx.arc(cx, cy, 10 * s, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = resolvedColor('--primary-foreground', '#ffffff');
  ctx.font = `600 ${12 * s}px system-ui, -apple-system, sans-serif`;
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';
  ctx.fillText(String(n), cx, cy + 0.5 * s);
}

async function cropOfTarget(
  frame: HTMLIFrameElement,
  target: BridgeTarget,
  n: number,
): Promise<Blob | null> {
  const shot = await requestPreviewSnapshot(frame, { timeout: 6000 });
  if (!shot.ok) return null;
  const img = new Image();
  img.src = shot.snapshot.dataUrl;
  await img.decode();
  const scale = shot.snapshot.w / Math.max(1, target.viewport.width);
  const box = target.position;
  const pad = Math.min(160, Math.max(48, Math.max(box.width, box.height) * 0.5));
  const want = {
    width: Math.max(box.width + pad * 2, 360),
    height: Math.max(box.height + pad * 2, 220),
  };
  const cx = box.x + box.width / 2;
  const cy = box.y + box.height / 2;
  const vw = target.viewport.width;
  const vh = target.viewport.height;
  const width = Math.min(want.width, vw);
  const height = Math.min(want.height, vh);
  const x = Math.min(Math.max(0, cx - width / 2), Math.max(0, vw - width));
  const y = Math.min(Math.max(0, cy - height / 2), Math.max(0, vh - height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.round(width * scale);
  canvas.height = Math.round(height * scale);
  const ctx = canvas.getContext('2d');
  if (ctx === null) return null;
  ctx.drawImage(
    img,
    x * scale,
    y * scale,
    width * scale,
    height * scale,
    0,
    0,
    canvas.width,
    canvas.height,
  );
  const local = {
    x: (box.x - x) * scale,
    y: (box.y - y) * scale,
    width: box.width * scale,
    height: box.height * scale,
  };
  ctx.strokeStyle = resolvedColor('--focus-ring', '#2563eb');
  ctx.lineWidth = 2 * scale;
  roundRect(ctx, local, 4 * scale);
  ctx.stroke();
  drawPin(
    ctx,
    Math.min(canvas.width - 12 * scale, local.x + local.width),
    Math.max(12 * scale, local.y),
    n,
    scale,
  );
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
}

async function cropOfPoint(
  image: HTMLImageElement,
  point: { x: number; y: number },
  n: number,
): Promise<Blob | null> {
  const img = new Image();
  img.src = image.currentSrc || image.src;
  await img.decode();
  const fullWidth = img.naturalWidth;
  const fullHeight = img.naturalHeight;
  const width = Math.min(fullWidth, Math.max(360, Math.round(fullWidth * 0.4)));
  const height = Math.min(fullHeight, Math.round(width * 0.6));
  const cx = point.x * fullWidth;
  const cy = point.y * fullHeight;
  const left = Math.min(Math.max(0, cx - width / 2), fullWidth - width);
  const top = Math.min(Math.max(0, cy - height / 2), fullHeight - height);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');
  if (ctx === null) return null;
  ctx.drawImage(img, left, top, width, height, 0, 0, width, height);
  drawPin(ctx, cx - left, cy - top, n, Math.max(1, width / 600));
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
}

async function textCard(note: ArtifactNote, phrase: string): Promise<Blob | null> {
  const s = 2;
  const canvas = document.createElement('canvas');
  canvas.width = 560 * s;
  canvas.height = 160 * s;
  const ctx = canvas.getContext('2d');
  if (ctx === null) return null;
  ctx.fillStyle = resolvedColor('--popover', '#ffffff');
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  drawPin(ctx, 28 * s, 30 * s, note.n, s);
  ctx.textAlign = 'left';
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = resolvedColor('--muted-foreground', '#5f6165');
  ctx.font = `400 ${13 * s}px system-ui, -apple-system, sans-serif`;
  ctx.fillText(`${note.fileName} · ${phrase}`.slice(0, 64), 48 * s, 35 * s);
  ctx.fillStyle = resolvedColor('--foreground', '#1f2328');
  ctx.font = `400 ${16 * s}px system-ui, -apple-system, sans-serif`;
  const words = Array.from(note.body);
  let line = '';
  let lineY = 72 * s;
  for (const char of words) {
    if (ctx.measureText(line + char).width > 500 * s) {
      ctx.fillText(line, 24 * s, lineY);
      line = '';
      lineY += 24 * s;
      if (lineY > 150 * s) break;
    }
    line += char;
  }
  if (lineY <= 150 * s) ctx.fillText(line, 24 * s, lineY);
  return new Promise((resolve) => canvas.toBlob(resolve, 'image/png'));
}

function relabel(token: string, label: string): string {
  return token.replace(/^!\[[^\]\n]*\]/, `![${label}]`);
}

type Placed = { id: string; position: BridgeRect };

type Picked =
  | { kind: 'element'; target: BridgeTarget; position: BridgeRect }
  | { kind: 'point'; x: number; y: number; position: BridgeRect };

export function AnnotationLayer({
  annotation,
  surfaceRef,
}: {
  annotation: Annotation;
  surfaceRef: RefObject<HTMLIFrameElement | HTMLImageElement | null>;
}) {
  const { t } = useI18n();
  const { live, teamId } = useLiveData();
  const { on, file, exit } = annotation;
  const saved = useFileNotes(file);
  const noteActions = useArtifactNoteActions(teamId);
  const [pending, setPending] = useState<ArtifactNote[]>([]);
  const notes = useMemo(() => [...saved, ...pending], [saved, pending]);
  const nextNumber = notes.reduce((max, note) => Math.max(max, note.n), 0) + 1;
  const shownQuestions = useShownQuestions();
  const prefill = useContext(ComposerPrefillContext);
  const layerRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const [box, setBox] = useState<BridgeRect | null>(null);
  const [hover, setHover] = useState<BridgeTarget | null>(null);
  const [picked, setPicked] = useState<Picked | null>(null);
  const [openPin, setOpenPin] = useState<string | null>(null);
  const [placed, setPlaced] = useState<Placed[]>([]);
  const [pageState, setPageState] = useState<readonly string[]>([]);
  const [body, setBody] = useState('');
  const taskScope = !file.scopeKey.startsWith('thread:');
  const todoQ = useTodo(taskScope ? file.scopeKey : undefined, live && taskScope);
  const buildId = todoQ.data?.latestBuildId ?? null;
  const question = shownQuestions.find(
    (request) =>
      request.item.forwardedTodoId === file.scopeKey ||
      (buildId !== null && request.item.askingSessionId === buildId),
  );

  const frameOf = useCallback(() => {
    const surface = surfaceRef.current;
    return surface instanceof HTMLIFrameElement ? surface : null;
  }, [surfaceRef]);
  const post = useCallback(
    (message: Record<string, unknown>) => {
      frameOf()?.contentWindow?.postMessage(message, '*');
    },
    [frameOf],
  );

  const notesRef = useRef(notes);
  notesRef.current = notes;
  const locate = useCallback(() => {
    const items = notesRef.current.flatMap((note) =>
      note.anchor.kind === 'element'
        ? [
            {
              id: note.id,
              selector: note.anchor.selector,
              elementId: note.anchor.elementId,
              label: note.anchor.label,
              text: note.anchor.text,
            },
          ]
        : [],
    );
    post({ type: COMMENT_BRIDGE_MESSAGES.locate, requestId: randomId(), items });
  }, [post]);

  useEffect(() => {
    post({ type: COMMENT_BRIDGE_MESSAGES.mode, enabled: on });
    if (!on) {
      setHover(null);
      setPicked(null);
    }
  }, [on, post]);

  const noteIds = notes.map((note) => note.id).join(' ');
  useEffect(() => {
    void noteIds;
    locate();
  }, [noteIds, locate]);

  useEffect(() => {
    const surface = surfaceRef.current;
    if (surface === null) return;
    const measure = () => {
      setBox({
        x: surface.offsetLeft,
        y: surface.offsetTop,
        width: surface.offsetWidth,
        height: surface.offsetHeight,
      });
      locate();
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(surface);
    if (surface.parentElement !== null) observer.observe(surface.parentElement);
    return () => observer.disconnect();
  }, [surfaceRef, locate]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      if (event.source == null || event.source !== frameOf()?.contentWindow) return;
      const data = event.data as { type?: unknown } | null;
      if (data === null || typeof data !== 'object') return;
      if (data.type === COMMENT_BRIDGE_MESSAGES.ready) {
        post({ type: COMMENT_BRIDGE_MESSAGES.mode, enabled: on });
        locate();
        return;
      }
      if (data.type === COMMENT_BRIDGE_MESSAGES.scroll) {
        locate();
        return;
      }
      if (data.type === COMMENT_BRIDGE_MESSAGES.hover) {
        setHover((data as { target?: BridgeTarget | null }).target ?? null);
        return;
      }
      if (data.type === COMMENT_BRIDGE_MESSAGES.target) {
        const target = (data as { target?: BridgeTarget }).target;
        if (target === undefined) return;
        setOpenPin(null);
        setBody('');
        setPicked({ kind: 'element', target, position: target.position });
        return;
      }
      if (data.type === COMMENT_BRIDGE_MESSAGES.located) {
        const results = (data as { results?: BridgeLocated[] }).results ?? [];
        setPageState((data as { pageState?: string[] }).pageState ?? []);
        setPlaced(
          results.flatMap((result) =>
            result.position === null ? [] : [{ id: result.id, position: result.position }],
          ),
        );
        return;
      }
      if (data.type === 'od:preview-keydown' && (data as { key?: unknown }).key === 'Escape') {
        if (picked !== null) setPicked(null);
        else exit();
      }
    };
    window.addEventListener('message', onMessage);
    return () => window.removeEventListener('message', onMessage);
  }, [frameOf, post, locate, on, exit, picked]);

  const routeNow = (): ArtifactNoteRoute => {
    if (question === undefined) return { kind: 'composer' };
    const draftKey = questionDraftKey({
      teamId: question.teamId,
      conversationId: question.conversationId,
      requestId: question.item.requestId,
    });
    return {
      kind: 'question',
      requestId: question.item.requestId,
      step: questionDraftStore.get(draftKey)?.step ?? 0,
    };
  };

  const save = async () => {
    const spot = picked;
    const surface = surfaceRef.current;
    const text = body.trim();
    if (spot === null || surface === null || text === '') return;
    const input: ArtifactNoteCreate = {
      n: nextNumber,
      fileName: file.fileName,
      versionLabel: file.versionLabel,
      scopeKey: file.scopeKey,
      anchor:
        spot.kind === 'point'
          ? { kind: 'point', x: spot.x, y: spot.y }
          : {
              kind: 'element',
              selector: spot.target.selector,
              elementId: spot.target.elementId,
              label: spot.target.label,
              name: spot.target.name,
              text: spot.target.text,
              state: spot.target.state,
            },
      body: text,
      token: '',
      route: routeNow(),
    };
    const note: ArtifactNote = {
      ...input,
      id: `pending:${randomId()}`,
      createdAt: Date.now(),
      sentAt: null,
      status: 'draft',
    };
    setPending((current) => [...current, note]);
    setPicked(null);
    setHover(null);
    setBody('');
    const settle = () => setPending((current) => current.filter((item) => item.id !== note.id));
    try {
      const crop =
        spot.kind === 'point' && surface instanceof HTMLImageElement
          ? cropOfPoint(surface, spot, note.n)
          : spot.kind === 'element' && surface instanceof HTMLIFrameElement
            ? cropOfTarget(surface, spot.target, note.n)
            : Promise.resolve(null);
      const blob = (await crop.catch(() => null)) ?? (await textCard(note, pickedPhrase(spot)));
      if (blob === null) return;
      const [token] = await uploadMessageAttachments(
        [new File([blob], t('批注-{n}.png', { n: note.n }), { type: 'image/png' })],
        t,
      );
      if (token === undefined || token === '') return;
      const labelled = relabel(token, noteLabel(note, t));
      await noteActions.create({ ...input, token: labelled });
      if (note.route.kind === 'composer') prefill?.(labelled);
    } finally {
      settle();
    }
  };

  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (isImeComposing(event)) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      setPicked(null);
      return;
    }
    if (event.key === 'Enter' && !event.shiftKey) {
      event.preventDefault();
      void save();
    }
  };

  const pickedPhrase = (spot: Picked): string =>
    spot.kind === 'element'
      ? [elementPhrase(spot.target, t), ...spot.target.state.slice(0, 1).map(stateValue)].join(
          ' · ',
        )
      : file.fileName;

  const pickPoint = (event: MouseEvent<HTMLButtonElement>) => {
    if (box === null) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const fromKeyboard = event.detail === 0;
    const x = fromKeyboard
      ? 0.5
      : Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
    const y = fromKeyboard
      ? 0.5
      : Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height));
    setOpenPin(null);
    setBody('');
    setPicked({
      kind: 'point',
      x,
      y,
      position: { x: x * box.width, y: y * box.height, width: 0, height: 0 },
    });
  };

  const layerRect = () => layerRef.current?.getBoundingClientRect() ?? new DOMRect();
  const anchorOf = (rect: BridgeRect) => ({
    getBoundingClientRect: () => {
      const base = layerRect();
      return new DOMRect(base.x + rect.x, base.y + rect.y, rect.width, rect.height);
    },
  });

  const statusOf = (note: ArtifactNote): string =>
    note.status === 'draft'
      ? note.route.kind === 'question'
        ? t('未发送 · 随回答一起发出')
        : t('未发送 · 随下一条消息发出')
      : note.status === 'handled'
        ? t('已处理')
        : t('已发送');

  if (box === null) return null;
  const pins = [
    ...placed.flatMap((spot) => {
      const note = notes.find((candidate) => candidate.id === spot.id);
      return note === undefined || !shownInState(note, pageState) ? [] : [{ note, spot }];
    }),
    ...notes.flatMap((note) =>
      note.anchor.kind === 'point'
        ? [
            {
              note,
              spot: {
                id: note.id,
                position: {
                  x: note.anchor.x * box.width,
                  y: note.anchor.y * box.height,
                  width: 0,
                  height: 0,
                },
              },
            },
          ]
        : [],
    ),
  ];
  const pointMode = on && surfaceRef.current instanceof HTMLImageElement;
  const shownPin = pins.find((pin) => pin.note.id === openPin);

  return (
    <div
      ref={layerRef}
      data-testid="artifact-annotation-layer"
      className="pointer-events-none absolute overflow-hidden"
      style={{ left: box.x, top: box.y, width: box.width, height: box.height }}
    >
      {pointMode && (
        <button
          type="button"
          data-testid="annotation-point-target"
          aria-label={t('点图上的位置加批注')}
          className="pointer-events-auto absolute inset-0 cursor-crosshair outline-none"
          onClick={pickPoint}
        />
      )}
      {on && hover !== null && picked === null && (
        <>
          <div
            data-testid="annotation-hover"
            className="absolute rounded-(--radius-mark) ring-2 ring-(--focus-ring)"
            style={{
              left: hover.position.x,
              top: hover.position.y,
              width: hover.position.width,
              height: hover.position.height,
            }}
          />
          <span
            className="absolute max-w-64 truncate rounded-(--radius-mark) bg-popover px-1.5 py-0.5 text-caption text-popover-foreground shadow-(--popover-edge)"
            style={{
              left: Math.max(0, hover.position.x),
              top: Math.max(0, hover.position.y - 24),
            }}
          >
            {elementPhrase(hover, t)}
          </span>
        </>
      )}
      {picked?.kind === 'point' && (
        <span
          aria-hidden
          className="absolute flex size-5 items-center justify-center rounded-full bg-primary text-caption font-semibold text-primary-foreground tabular-nums shadow-(--popover-edge)"
          style={{ left: picked.position.x - 10, top: picked.position.y - 10 }}
        >
          {nextNumber}
        </span>
      )}
      {picked?.kind === 'element' && (
        <div
          className="absolute rounded-(--radius-mark) ring-2 ring-(--focus-ring)"
          style={{
            left: picked.position.x,
            top: picked.position.y,
            width: picked.position.width,
            height: picked.position.height,
          }}
        />
      )}
      {pins.map(({ note, spot }) => {
        const done = note.status === 'handled';
        return (
          <button
            key={note.id}
            type="button"
            data-testid="annotation-pin"
            data-state={note.status}
            aria-label={t('批注 {n}', { n: note.n })}
            className={cn(
              'pointer-events-auto absolute flex h-5 min-w-5 cursor-pointer items-center justify-center gap-0.5 rounded-full px-1 text-caption font-semibold tabular-nums shadow-(--popover-edge) after:absolute after:-inset-1',
              done ? 'bg-popover text-content-secondary' : 'bg-primary text-primary-foreground',
            )}
            style={{
              left: Math.min(
                box.width - 24,
                Math.max(4, spot.position.x + spot.position.width - 10),
              ),
              top: Math.max(4, spot.position.y - 10),
            }}
            onClick={() => {
              setPicked(null);
              setOpenPin((current) => (current === note.id ? null : note.id));
            }}
          >
            {done && <Check aria-hidden className="size-3" strokeWidth={2} />}
            {note.n}
          </button>
        );
      })}
      <Popover
        open={picked !== null}
        onOpenChange={(open) => {
          if (!open) setPicked(null);
        }}
      >
        {picked !== null && (
          <PopoverContent
            anchor={anchorOf(picked.position)}
            side="bottom"
            align="start"
            sideOffset={8}
            data-testid="annotation-composer"
            className="w-80"
            initialFocus={inputRef}
          >
            <p className="m-0 truncate text-caption text-content-secondary">
              {pickedPhrase(picked)}
            </p>
            <Textarea
              ref={inputRef}
              data-testid="annotation-input"
              value={body}
              rows={3}
              placeholder={t('写下要改的地方')}
              aria-label={t('批注内容')}
              className="min-h-16 resize-none"
              onChange={(event) => setBody(event.target.value)}
              onKeyDown={onKeyDown}
            />
            <div className="flex items-center justify-between gap-2">
              <span className="text-caption text-content-secondary">
                {question !== undefined
                  ? t('会附在「{q}」的回答里', {
                      q: question.item.questions[0]?.header ?? t('提问'),
                    })
                  : t('会附在下一条消息里')}
              </span>
              <Button
                type="button"
                variant="primary"
                size="sm"
                data-testid="annotation-save"
                disabled={body.trim() === ''}
                onClick={() => void save()}
              >
                {t('添加')}
              </Button>
            </div>
          </PopoverContent>
        )}
      </Popover>
      <Popover
        open={shownPin !== undefined}
        onOpenChange={(open) => {
          if (!open) setOpenPin(null);
        }}
      >
        {shownPin !== undefined && (
          <PopoverContent
            anchor={anchorOf(shownPin.spot.position)}
            side="bottom"
            align="end"
            sideOffset={8}
            data-testid="annotation-note"
            className="w-72"
          >
            <p className="m-0 flex items-center gap-1.5 text-caption text-content-secondary">
              <span className="min-w-0 flex-1 truncate">
                {t('批注 {n}', { n: shownPin.note.n })}
                {shownPin.note.anchor.kind === 'element'
                  ? ` · ${elementPhrase(shownPin.note.anchor, t)}`
                  : ''}
              </span>
              <span data-testid="annotation-note-status" className="flex-none">
                {statusOf(shownPin.note)}
              </span>
            </p>
            <p className="m-0 text-ui whitespace-pre-wrap text-foreground">{shownPin.note.body}</p>
            {shownPin.note.status === 'draft' && !shownPin.note.id.startsWith('pending:') && (
              <div className="flex justify-end">
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid="annotation-delete"
                  onClick={() => {
                    setOpenPin(null);
                    noteActions.remove(shownPin.note.id);
                  }}
                >
                  {t('删除')}
                </Button>
              </div>
            )}
          </PopoverContent>
        )}
      </Popover>
    </div>
  );
}
