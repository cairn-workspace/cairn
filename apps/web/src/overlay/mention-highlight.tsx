import { type RefObject, useLayoutEffect, useMemo, useRef } from 'react';
import {
  type DisplayMention,
  findDisplayMentions,
  type MentionRegistry,
} from './mention-display.js';
import type { MentionKind } from './mention-token.js';
import { findListMarkers, type ListMarkerKind, type ListMarkerSpan } from './ordered-list.js';

const MIRRORED = [
  'fontFamily',
  'fontSize',
  'fontWeight',
  'fontStyle',
  'fontVariantNumeric',
  'letterSpacing',
  'lineHeight',
  'paddingTop',
  'paddingRight',
  'paddingBottom',
  'paddingLeft',
  'borderTopWidth',
  'borderRightWidth',
  'borderBottomWidth',
  'borderLeftWidth',
  'textIndent',
  'tabSize',
  'wordSpacing',
] as const;

const KIND_SKIN: Record<MentionKind, string> = {
  agent: 'bg-secondary text-content-secondary',
  skill: 'bg-secondary text-content-secondary',
  machine: 'bg-secondary text-content-secondary',
  project: 'bg-secondary text-content-secondary',
  todo: 'bg-(--spot-soft) text-(--spot-text-on-tint)',
};

const LIST_MARKER_SKIN = 'text-content-secondary';

export const MENTION_EDITOR_CLS =
  'relative z-10 bg-transparent text-transparent caret-foreground selection:bg-(--focus-halo) selection:text-transparent whitespace-pre-wrap break-words';

type Piece =
  | { text: string; kind?: undefined; listKind?: undefined }
  | { text: string; kind: MentionKind; listKind?: undefined }
  | { text: string; kind?: undefined; listKind: ListMarkerKind };

function pieces(text: string, mentions: DisplayMention[], markers: ListMarkerSpan[]): Piece[] {
  const spans: (
    | { start: number; end: number; kind: MentionKind; listKind?: undefined }
    | { start: number; end: number; kind?: undefined; listKind: ListMarkerKind }
  )[] = [
    ...mentions.map((hit) => ({ start: hit.start, end: hit.end, kind: hit.kind })),
    ...markers.map((marker) => ({ start: marker.start, end: marker.end, listKind: marker.kind })),
  ].sort((a, b) => a.start - b.start);

  const out: Piece[] = [];
  let cursor = 0;
  for (const hit of spans) {
    if (hit.start < cursor) continue;
    if (hit.start > cursor) out.push({ text: text.slice(cursor, hit.start) });
    out.push(
      hit.kind !== undefined
        ? { text: text.slice(hit.start, hit.end), kind: hit.kind }
        : { text: text.slice(hit.start, hit.end), listKind: hit.listKind },
    );
    cursor = hit.end;
  }
  out.push({ text: `${text.slice(cursor)}​` });
  return out;
}

function listHang(mirror: HTMLDivElement): number {
  const markers = mirror.querySelectorAll<HTMLElement>('[data-list-marker]');
  if (markers.length === 0) return 0;
  const box = mirror.getBoundingClientRect();
  const style = getComputedStyle(mirror);
  const lineLeft =
    box.left + Number.parseFloat(style.borderLeftWidth) + Number.parseFloat(style.paddingLeft);
  return [...markers].reduce((widest, marker) => {
    const token = marker.firstChild;
    const rest = marker.nextElementSibling?.firstChild;
    if (token === null || rest == null) return widest;
    const spaces = /^ */.exec(rest.textContent ?? '')?.[0].length ?? 0;
    const range = document.createRange();
    range.setStart(token, 0);
    range.setEnd(rest, spaces);
    return Math.max(widest, range.getBoundingClientRect().right - lineLeft);
  }, 0);
}

function hangLists(field: HTMLDivElement, mirror: HTMLDivElement) {
  const hang = listHang(mirror);
  const indent = hang > 0 ? `${Math.round(hang * 100) / 100}px hanging each-line` : '';
  if (field.style.textIndent !== indent) field.style.textIndent = indent;
  if (mirror.style.textIndent !== indent) mirror.style.textIndent = indent;
}

function syncGeometry(field: HTMLDivElement, mirror: HTMLDivElement) {
  const style = getComputedStyle(field);
  const left = field.offsetLeft;
  const top = field.offsetTop;
  const rect = field.getBoundingClientRect();
  const width = rect.width;
  const height = rect.height;
  const offsetWidth = field.offsetWidth;
  const clientWidth = field.clientWidth;
  const scrollTop = field.scrollTop;
  const scrollbar =
    offsetWidth -
    clientWidth -
    Number.parseFloat(style.borderLeftWidth) -
    Number.parseFloat(style.borderRightWidth);
  const paddingRight = `${Number.parseFloat(style.paddingRight) + Math.max(0, scrollbar)}px`;
  mirror.style.left = `${left}px`;
  mirror.style.top = `${top}px`;
  mirror.style.width = `${width}px`;
  mirror.style.height = `${height}px`;
  mirror.style.paddingRight = paddingRight;
  mirror.scrollTop = scrollTop;
}

export function MentionHighlight({
  text,
  registry,
  editorRef,
  suppressedListLines,
}: {
  text: string;
  registry: MentionRegistry;
  editorRef: RefObject<HTMLDivElement | null>;
  suppressedListLines?: ReadonlySet<number> | null;
}) {
  const mirrorRef = useRef<HTMLDivElement | null>(null);
  const textRef = useRef(text);
  textRef.current = text;
  const syncedRef = useRef(false);
  const syncRef = useRef<(() => void) | null>(null);
  const parts = useMemo(
    () =>
      pieces(text, findDisplayMentions(text, registry), findListMarkers(text, suppressedListLines)),
    [text, registry, suppressedListLines],
  );

  useLayoutEffect(() => {
    const field = editorRef.current;
    const mirror = mirrorRef.current;
    if (field == null || mirror == null) return;
    const sync = () => {
      if (textRef.current === '' && !syncedRef.current) return;
      const style = getComputedStyle(field);
      const mirroredValues = MIRRORED.map((key) => [key, style[key]] as const);
      const left = field.offsetLeft;
      const top = field.offsetTop;
      const width = field.offsetWidth;
      const height = field.offsetHeight;
      const clientWidth = field.clientWidth;
      const scrollTop = field.scrollTop;
      const scrollbar =
        width -
        clientWidth -
        Number.parseFloat(style.borderLeftWidth) -
        Number.parseFloat(style.borderRightWidth);
      const paddingRight = `${Number.parseFloat(style.paddingRight) + Math.max(0, scrollbar)}px`;
      mirror.style.boxSizing = 'border-box';
      for (const [key, value] of mirroredValues) mirror.style[key] = value;
      mirror.style.left = `${left}px`;
      mirror.style.top = `${top}px`;
      mirror.style.width = `${width}px`;
      mirror.style.height = `${height}px`;
      mirror.style.paddingRight = paddingRight;
      mirror.scrollTop = scrollTop;
      syncedRef.current = true;
    };
    syncRef.current = sync;
    syncedRef.current = false;
    if (textRef.current !== '') sync();
    const frame = requestAnimationFrame(sync);
    const observer = new ResizeObserver(sync);
    observer.observe(field);
    field.addEventListener('scroll', sync);
    return () => {
      syncRef.current = null;
      cancelAnimationFrame(frame);
      observer.disconnect();
      field.removeEventListener('scroll', sync);
    };
  }, [editorRef]);

  useLayoutEffect(() => {
    const field = editorRef.current;
    const mirror = mirrorRef.current;
    if (field == null || mirror == null) return;
    if (text === '' && field.style.textIndent === '' && mirror.style.textIndent === '') return;
    if (!syncedRef.current) syncRef.current?.();
    let current = true;
    queueMicrotask(() => {
      const currentField = editorRef.current;
      const currentMirror = mirrorRef.current;
      if (current && currentField != null && currentMirror != null) {
        syncGeometry(currentField, currentMirror);
      }
    });
    hangLists(field, mirror);
    return () => {
      current = false;
    };
  });

  return (
    <div
      ref={mirrorRef}
      aria-hidden="true"
      data-testid="mention-highlight"
      className="pointer-events-none absolute overflow-hidden border-solid border-transparent break-words whitespace-pre-wrap text-foreground"
    >
      {parts.map((part, i) =>
        part.kind !== undefined ? (
          <span
            key={i}
            data-mention-kind={part.kind}
            className={`box-decoration-clone rounded-(--radius-mark) ${KIND_SKIN[part.kind]}`}
          >
            {part.text}
          </span>
        ) : part.listKind !== undefined ? (
          <span key={i} data-list-marker={part.listKind} className={LIST_MARKER_SKIN}>
            {part.text}
          </span>
        ) : (
          <span key={i}>{part.text}</span>
        ),
      )}
    </div>
  );
}
