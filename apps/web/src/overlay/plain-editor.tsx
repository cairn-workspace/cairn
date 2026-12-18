import {
  type FocusEvent,
  type HTMLAttributes,
  type KeyboardEvent,
  type Ref,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
} from 'react';
import { isImeComposing } from '../lib/ime.js';
import {
  applyPlainInput,
  createPlainHistory,
  followExternalValue,
  type PlainEditKind,
  type PlainSnapshot,
  plainDomText,
  plainEditKind,
  readPlainValue,
  recordPlainEdit,
  redoPlain,
  undoPlain,
} from './plain-text.js';

function offsetIn(field: HTMLElement, node: Node, offset: number): number | null {
  if (node !== field && !field.contains(node)) return null;
  const range = document.createRange();
  range.selectNodeContents(field);
  range.setEnd(node, offset);
  return range.toString().length;
}

export function plainSelection(field: HTMLElement): { start: number; end: number } | null {
  const selection = field.ownerDocument.getSelection();
  if (selection === null || selection.rangeCount === 0) return null;
  const range = selection.getRangeAt(0);
  const start = offsetIn(field, range.startContainer, range.startOffset);
  const end = offsetIn(field, range.endContainer, range.endOffset);
  if (start === null || end === null) return null;
  const length = readPlainValue(field).length;
  return { start: Math.min(start, length), end: Math.min(end, length) };
}

function pointAt(field: HTMLElement, offset: number): { node: Node; offset: number } {
  const walker = field.ownerDocument.createTreeWalker(field, NodeFilter.SHOW_TEXT);
  let left = offset;
  let last: Text | null = null;
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const text = node as Text;
    if (left <= text.length) return { node: text, offset: left };
    left -= text.length;
    last = text;
  }
  return last === null ? { node: field, offset: 0 } : { node: last, offset: last.length };
}

export function setPlainSelection(field: HTMLElement, start: number, end = start): void {
  const selection = field.ownerDocument.getSelection();
  if (selection === null) return;
  const from = pointAt(field, start);
  const to = end === start ? from : pointAt(field, end);
  const range = field.ownerDocument.createRange();
  range.setStart(from.node, from.offset);
  range.setEnd(to.node, to.offset);
  selection.removeAllRanges();
  selection.addRange(range);
}

export function plainCaret(field: HTMLElement): number {
  return plainSelection(field)?.end ?? readPlainValue(field).length;
}

function writeDom(field: HTMLElement, value: string): void {
  const text = plainDomText(value);
  const only = field.childNodes.length === 1 ? field.firstChild : null;
  if (only instanceof Text) {
    if (text === '') field.replaceChildren();
    else if (only.data !== text) only.data = text;
    return;
  }
  if (text === '') field.replaceChildren();
  else field.replaceChildren(field.ownerDocument.createTextNode(text));
}

function revealCaret(field: HTMLElement, caret: number): void {
  if (field.scrollHeight <= field.clientHeight) return;
  if (caret >= readPlainValue(field).length) {
    field.scrollTop = field.scrollHeight;
    return;
  }
  const selection = field.ownerDocument.getSelection();
  const rect =
    selection !== null && selection.rangeCount > 0
      ? selection.getRangeAt(0).getClientRects()[0]
      : undefined;
  if (rect === undefined) return;
  const box = field.getBoundingClientRect();
  if (rect.bottom > box.bottom) field.scrollTop += rect.bottom - box.bottom;
  else if (rect.top < box.top) field.scrollTop -= box.top - rect.top;
}

const isUndoKey = (event: KeyboardEvent<HTMLDivElement>) =>
  (event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === 'z';
const isRedoKey = (event: KeyboardEvent<HTMLDivElement>) =>
  (isUndoKey(event) && event.shiftKey) ||
  (event.ctrlKey && !event.metaKey && !event.shiftKey && event.key.toLowerCase() === 'y');

export interface PlainEditorProps
  extends Omit<
    HTMLAttributes<HTMLDivElement>,
    'children' | 'contentEditable' | 'defaultValue' | 'onChange' | 'onInput' | 'placeholder'
  > {
  value: string;
  onValueChange: (next: string, composing: boolean) => void;
  readOnly?: boolean;
  placeholder?: string;
  ref?: Ref<HTMLDivElement>;
}

export function PlainEditor({
  value,
  onValueChange,
  readOnly = false,
  placeholder,
  ref,
  onKeyDown,
  onFocus,
  onBlur,
  onCompositionStart,
  onCompositionEnd,
  ...rest
}: PlainEditorProps) {
  const fieldRef = useRef<HTMLDivElement | null>(null);
  const shownRef = useRef<string | null>(null);
  const historyRef = useRef(createPlainHistory());
  const composingRef = useRef(false);
  const caretRef = useRef<number | null>(null);
  const pointerRef = useRef(false);
  const changeRef = useRef(onValueChange);
  changeRef.current = onValueChange;
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;

  const attach = useCallback(
    (node: HTMLDivElement | null) => {
      fieldRef.current = node;
      if (typeof ref === 'function') return ref(node);
      if (ref != null) ref.current = node;
      return undefined;
    },
    [ref],
  );

  const commit = useCallback((field: HTMLDivElement, next: PlainSnapshot, kind: PlainEditKind) => {
    const shown = shownRef.current ?? '';
    const before = { value: shown, caret: plainCaret(field) };
    writeDom(field, next.value);
    setPlainSelection(field, next.caret);
    revealCaret(field, next.caret);
    caretRef.current = next.caret;
    if (next.value === shown) return;
    recordPlainEdit(historyRef.current, before, kind, Date.now());
    shownRef.current = next.value;
    changeRef.current(next.value, false);
  }, []);

  const travel = useCallback((field: HTMLDivElement, direction: 'undo' | 'redo') => {
    const current = { value: shownRef.current ?? '', caret: plainCaret(field) };
    const target =
      direction === 'undo'
        ? undoPlain(historyRef.current, current)
        : redoPlain(historyRef.current, current);
    if (target === null) return;
    writeDom(field, target.value);
    setPlainSelection(field, target.caret);
    revealCaret(field, target.caret);
    caretRef.current = target.caret;
    shownRef.current = target.value;
    changeRef.current(target.value, false);
  }, []);

  const readBack = useCallback((field: HTMLDivElement) => {
    const next = readPlainValue(field);
    const shown = shownRef.current ?? '';
    if (!composingRef.current) {
      const caret = plainCaret(field);
      writeDom(field, next);
      if (field.ownerDocument.activeElement === field) setPlainSelection(field, caret);
      caretRef.current = caret;
    }
    if (next === shown) return;
    recordPlainEdit(historyRef.current, { value: shown, caret: next.length }, 'type', Date.now());
    shownRef.current = next;
    changeRef.current(next, composingRef.current);
  }, []);

  useLayoutEffect(() => {
    const field = fieldRef.current;
    if (field === null || composingRef.current) return;
    if (shownRef.current === value && readPlainValue(field) === value) return;
    const first = shownRef.current === null;
    const before = { value: shownRef.current ?? '', caret: caretRef.current ?? 0 };
    writeDom(field, value);
    shownRef.current = value;
    caretRef.current = value.length;
    if (field.ownerDocument.activeElement === field) setPlainSelection(field, value.length);
    followExternalValue(historyRef.current, first ? null : before, Date.now());
  }, [value]);

  useEffect(() => {
    const field = fieldRef.current;
    if (field === null) return;
    const onBeforeInput = (event: InputEvent) => {
      if (readOnlyRef.current) {
        event.preventDefault();
        return;
      }
      if (!event.cancelable || event.isComposing || event.inputType.includes('Composition')) return;
      event.preventDefault();
      if (event.inputType === 'historyUndo' || event.inputType === 'historyRedo') {
        travel(field, event.inputType === 'historyUndo' ? 'undo' : 'redo');
        return;
      }
      const target = event.getTargetRanges()[0];
      const fromTarget =
        target !== undefined
          ? {
              start: offsetIn(field, target.startContainer, target.startOffset),
              end: offsetIn(field, target.endContainer, target.endOffset),
            }
          : null;
      const selection =
        fromTarget !== null && fromTarget.start !== null && fromTarget.end !== null
          ? { start: fromTarget.start, end: fromTarget.end }
          : (plainSelection(field) ?? { start: 0, end: 0 });
      const shown = shownRef.current ?? '';
      const next = applyPlainInput(
        shown,
        {
          start: Math.min(selection.start, shown.length),
          end: Math.min(selection.end, shown.length),
        },
        {
          type: event.inputType,
          data: event.data ?? event.dataTransfer?.getData('text/plain') ?? null,
        },
      );
      if (next !== null) commit(field, next, plainEditKind(event.inputType));
    };
    const onInput = (event: Event) => {
      if (!(event as InputEvent).isComposing) composingRef.current = false;
      readBack(field);
    };
    const onCompositionCancel = () => {
      composingRef.current = false;
      readBack(field);
    };
    const onWindowBlur = () => {
      if (!composingRef.current) return;
      composingRef.current = false;
      readBack(field);
    };
    const onVisibilityChange = () => {
      if (document.visibilityState !== 'hidden' || !composingRef.current) return;
      composingRef.current = false;
      readBack(field);
    };
    field.addEventListener('beforeinput', onBeforeInput);
    field.addEventListener('input', onInput);
    field.addEventListener('compositioncancel', onCompositionCancel);
    window.addEventListener('blur', onWindowBlur);
    document.addEventListener('visibilitychange', onVisibilityChange);
    return () => {
      field.removeEventListener('beforeinput', onBeforeInput);
      field.removeEventListener('input', onInput);
      field.removeEventListener('compositioncancel', onCompositionCancel);
      window.removeEventListener('blur', onWindowBlur);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [commit, travel, readBack]);

  return (
    <div
      ref={attach}
      role="textbox"
      aria-multiline="true"
      aria-readonly={readOnly || undefined}
      aria-placeholder={placeholder}
      aria-label={placeholder}
      tabIndex={0}
      spellCheck
      {...rest}
      contentEditable={readOnly ? false : 'plaintext-only'}
      suppressContentEditableWarning
      onKeyDown={(event) => {
        onKeyDown?.(event);
        if (event.defaultPrevented || readOnly || isImeComposing(event)) return;
        if (isRedoKey(event)) {
          event.preventDefault();
          travel(event.currentTarget, 'redo');
        } else if (isUndoKey(event)) {
          event.preventDefault();
          travel(event.currentTarget, 'undo');
        }
      }}
      onPointerDownCapture={() => {
        pointerRef.current = true;
      }}
      onFocus={(event: FocusEvent<HTMLDivElement>) => {
        const field = event.currentTarget;
        if (!pointerRef.current)
          setPlainSelection(field, caretRef.current ?? readPlainValue(field).length);
        pointerRef.current = false;
        onFocus?.(event);
      }}
      onBlur={(event: FocusEvent<HTMLDivElement>) => {
        pointerRef.current = false;
        if (composingRef.current) {
          composingRef.current = false;
          readBack(event.currentTarget);
        }
        caretRef.current = plainSelection(event.currentTarget)?.end ?? caretRef.current;
        onBlur?.(event);
      }}
      onCompositionStart={(event) => {
        composingRef.current = true;
        onCompositionStart?.(event);
      }}
      onCompositionEnd={(event) => {
        composingRef.current = false;
        readBack(event.currentTarget);
        onCompositionEnd?.(event);
      }}
    />
  );
}
