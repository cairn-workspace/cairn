import { Popover as PopoverPrimitive } from '@base-ui/react/popover';
import { cn } from 'cn';
import { ArrowUp, TextQuote } from 'lucide-react';
import {
  type ClipboardEvent as ReactClipboardEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { IconTooltip } from '../components/icon-tooltip.js';
import { Button } from '../components/ui/button.js';
import { Popover } from '../components/ui/popover.js';
import { Textarea } from '../components/ui/textarea.js';
import { useI18n } from '../i18n/provider.js';
import { KeptRange, onScrollbar } from '../kept-range.js';
import { useKeyCommand } from '../keymap/keymap.js';
import { isImeComposing } from '../lib/ime.js';
import { cancelDialogEscape } from '../overlay/hotkeys.js';
import { useQuoteMarks } from './quote-mark.js';
import { REPLY_SOURCE_ATTR, type ReplyQuoteDraft } from './reply-source-highlight.js';
import {
  chooseSelectionPopupSide,
  createSelectionTracker,
  replyableText,
  spansOverlap,
  type VerticalSpan,
  visibleConversationBounds,
} from './selection-reply-model.js';

interface Target {
  conversation: HTMLElement;
  range: KeptRange;
  sourceMessageId: string;
  text: string;
}

const NO_RECT = { x: 0, y: 0, width: 0, height: 0, top: 0, right: 0, bottom: 0, left: 0 };

const PILL_CLS =
  'z-(--z-popover) flex h-9 items-center gap-0.5 rounded-full bg-popover p-0.5 text-popover-foreground shadow-(--popover-edge) outline-hidden select-none';
const PILL_BUTTON_CLS =
  'cursor-pointer gap-1.5 rounded-full border-0 text-ui font-medium text-foreground hover:bg-menu-hover hover:text-foreground dark:hover:bg-menu-hover [&_svg]:text-content-secondary';
const BOX_CLS =
  'z-(--z-popover) flex w-56 max-w-[calc(100vw-24px)] min-h-9 gap-2 bg-popover pr-1 pl-3 text-popover-foreground shadow-(--popover-edge) outline-hidden data-open:animate-in data-open:fade-in-0 data-open:zoom-in-95 duration-100';

function sourceOf(node: Node, container: HTMLElement): HTMLElement | null {
  const element = node instanceof HTMLElement ? node : node.parentElement;
  const source = element?.closest<HTMLElement>(`[${REPLY_SOURCE_ATTR}]`) ?? null;
  return source !== null && container.contains(source) ? source : null;
}

function firstLineRectOf(source: HTMLElement): VerticalSpan | null {
  const doc = source.ownerDocument;
  const walker = doc.createTreeWalker(source, NodeFilter.SHOW_TEXT);
  let node = walker.nextNode();
  while (node !== null) {
    const content = node.textContent ?? '';
    const idx = content.search(/\S/);
    if (idx !== -1) {
      const probe = doc.createRange();
      probe.setStart(node, idx);
      probe.setEnd(node, Math.min(idx + 1, content.length));
      const rect = probe.getBoundingClientRect();
      if (rect.height > 0) return { top: rect.top, bottom: rect.bottom };
    }
    node = walker.nextNode();
  }
  const rect = source.getBoundingClientRect();
  return rect.height > 0 ? { top: rect.top, bottom: Math.min(rect.bottom, rect.top + 24) } : null;
}

function targetOf(container: HTMLElement): Target | null {
  if (container.closest('[inert]') !== null) return null;
  const selection = container.ownerDocument.getSelection();
  if (selection === null || selection.rangeCount === 0 || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  const start = sourceOf(range.startContainer, container);
  if (start === null || start !== sourceOf(range.endContainer, container)) return null;
  const sourceMessageId = start.getAttribute(REPLY_SOURCE_ATTR);
  const text = replyableText(selection.toString());
  if (sourceMessageId === null || sourceMessageId === '' || text === null) return null;
  return {
    conversation: container,
    range: KeptRange.of(range),
    sourceMessageId,
    text,
  };
}

function conversationBounds(
  conversation: HTMLElement,
  bottomObstacle: HTMLElement | null | undefined,
) {
  return visibleConversationBounds(
    conversation.getBoundingClientRect(),
    bottomObstacle?.getBoundingClientRect().top,
  );
}

export function SelectionReply({
  containerRef,
  bottomObstacleRef,
  enabled,
  onAddQuote,
  onSendQuote,
}: {
  containerRef: RefObject<HTMLElement | null>;
  bottomObstacleRef?: RefObject<HTMLElement | null>;
  enabled: boolean;
  onAddQuote: (draft: ReplyQuoteDraft, text: string) => void;
  onSendQuote: (draft: ReplyQuoteDraft, text: string) => void;
}) {
  const { t } = useI18n();
  const [target, setTarget] = useState<Target | null>(null);
  const [boxOpen, setBoxOpen] = useState(false);
  const [text, setText] = useState('');
  const [inputEl, setInputEl] = useState<HTMLTextAreaElement | null>(null);
  const textRef = useRef(text);
  textRef.current = text;
  const floatRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const focusInput = useCallback((el: HTMLTextAreaElement | null) => {
    inputRef.current = el;
    setInputEl(el);
  }, []);

  const dismiss = useCallback(() => {
    containerRef.current?.ownerDocument.getSelection()?.removeAllRanges();
    setTarget(null);
    setBoxOpen(false);
    setText('');
  }, [containerRef]);

  const openBox = useCallback(() => {
    if (target === null) return;
    setBoxOpen(true);
  }, [target]);

  useEffect(() => {
    const container = containerRef.current;
    if (!enabled || container === null) {
      setTarget(null);
      setBoxOpen(false);
      setText('');
      return;
    }
    const doc = container.ownerDocument;
    const tracker = createSelectionTracker({
      targetOf: () => targetOf(container),
      setTarget: (next, isTouch = false) => {
        setTarget(next);
        if (next === null) {
          setBoxOpen(false);
          setText('');
        } else {
          setBoxOpen(!isTouch);
        }
      },
      floatingHasFocus: () => floatRef.current?.contains(doc.activeElement) === true,
      timers: window,
    });
    const onSelectionChange = () => {
      const selection = doc.getSelection();
      tracker.selectionChange(selection === null || selection.isCollapsed);
    };
    const onPointerDown = (event: PointerEvent) => {
      if (onScrollbar(event)) return;
      const insideFloating = floatRef.current?.contains(event.target as Node) === true;
      tracker.pointerDown(event.pointerType, insideFloating);
      if (insideFloating) return;
      setBoxOpen(false);
      setText('');
    };
    const onPointerUp = (event: PointerEvent) => tracker.pointerUp(event.pointerType);
    doc.addEventListener('selectionchange', onSelectionChange);
    doc.addEventListener('pointerdown', onPointerDown, true);
    doc.addEventListener('pointerup', onPointerUp, true);
    return () => {
      tracker.cancel();
      doc.removeEventListener('selectionchange', onSelectionChange);
      doc.removeEventListener('pointerdown', onPointerDown, true);
      doc.removeEventListener('pointerup', onPointerUp, true);
    };
  }, [enabled, containerRef]);

  const offered = target !== null && !boxOpen;
  useKeyCommand('selection.reply', openBox, offered);
  useKeyCommand('selection.dismiss', dismiss, offered);

  const marked = useMemo(() => (target === null ? [] : [target.range]), [target]);
  const rowMoves = useQuoteMarks(marked);

  useEffect(() => {
    if (target === null) return;
    const conversation = target.conversation;
    if (conversation.closest('[inert]') !== null) {
      dismiss();
      return;
    }
    const doc = conversation.ownerDocument;
    const onFocusIn = (event: FocusEvent) => {
      if (event.target != null && floatRef.current?.contains(event.target as Node) !== true) {
        dismiss();
      }
    };
    doc.addEventListener('focusin', onFocusIn, true);
    let observer: MutationObserver | null = null;
    if (typeof MutationObserver !== 'undefined') {
      observer = new MutationObserver(() => {
        if (conversation.closest('[inert]') !== null) dismiss();
      });
      for (let el: HTMLElement | null = conversation; el !== null; el = el.parentElement) {
        observer.observe(el, { attributes: true, attributeFilter: ['inert'] });
      }
    }
    return () => {
      doc.removeEventListener('focusin', onFocusIn, true);
      observer?.disconnect();
    };
  }, [target, dismiss]);

  useLayoutEffect(() => {
    if (boxOpen && target !== null && inputEl !== null) {
      inputRef.current?.focus({ preventScroll: true });
    }
  }, [boxOpen, target, inputEl]);

  const [inView, setInView] = useState(true);
  useLayoutEffect(() => {
    if (target === null) return;
    const measure = () => {
      const rect = target.range.current()?.getBoundingClientRect() ?? null;
      const { bounds } = conversationBounds(target.conversation, bottomObstacleRef?.current);
      setInView(rect !== null && rect.height > 0 && spansOverlap(rect, bounds));
    };
    measure();
    let frame: number | null = null;
    const onMove = () => {
      if (frame !== null) return;
      frame = window.requestAnimationFrame(() => {
        frame = null;
        measure();
      });
    };
    window.addEventListener('scroll', onMove, { capture: true, passive: true });
    return () => {
      if (frame !== null) window.cancelAnimationFrame(frame);
      window.removeEventListener('scroll', onMove, { capture: true });
    };
  }, [target, rowMoves, bottomObstacleRef]);

  const virtualAnchor = useMemo(
    () =>
      target === null
        ? null
        : {
            getBoundingClientRect: () => target.range.current()?.getBoundingClientRect() ?? NO_RECT,
            contextElement: target.conversation.firstElementChild ?? undefined,
          },
    [target, rowMoves],
  );

  if (target === null || virtualAnchor === null) return null;
  const draft = {
    sourceMessageId: target.sourceMessageId,
    quote: target.text,
    range: target.range,
  };
  const onBoxCopy = (event: ReactClipboardEvent<HTMLTextAreaElement>) => {
    const input = event.currentTarget;
    if (input.selectionStart !== input.selectionEnd) return;
    event.preventDefault();
    event.clipboardData.setData('text/plain', target.text);
  };
  const onBoxKey = (event: ReactKeyboardEvent<HTMLTextAreaElement>) => {
    if (isImeComposing(event)) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      dismiss();
      return;
    }
    if (event.key !== 'Enter' || event.shiftKey || event.altKey) return;
    event.preventDefault();
    if (event.metaKey || event.ctrlKey) {
      if (text.trim() === '') return;
      onSendQuote(draft, text.trim());
    } else {
      onAddQuote(draft, text.trim());
    }
    dismiss();
  };
  const multiline = text.includes('\n');
  const hasText = text.trim() !== '';
  const shownRange = target.range.current();
  const selectionRect = shownRange?.getBoundingClientRect() ?? NO_RECT;
  const sourceElement =
    shownRange === null ? null : sourceOf(shownRange.startContainer, target.conversation);
  const firstLineRect = sourceElement === null ? null : firstLineRectOf(sourceElement);
  const measuredHeight = floatRef.current?.offsetHeight ?? 0;
  const estimatedHeight = Math.max(measuredHeight, boxOpen ? 44 : 36);
  const { bounds, bottomInset } = conversationBounds(
    target.conversation,
    bottomObstacleRef?.current,
  );
  const popupSide = chooseSelectionPopupSide({
    selectionRect,
    firstLineRect,
    popupHeight: estimatedHeight,
    bounds,
    sideOffset: 6,
    collisionPadding: 12,
  });
  return (
    // The pill's keys are keymap bindings; base-ui would take Escape at the document and stop it, so let it pass.
    <Popover open onOpenChange={(_open, details) => cancelDialogEscape(details)}>
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Positioner
          anchor={virtualAnchor}
          positionMethod="fixed"
          side={popupSide}
          align="center"
          sideOffset={6}
          collisionPadding={{ top: 12, right: 12, bottom: bottomInset, left: 12 }}
          collisionBoundary={target.conversation}
          className="isolate z-(--z-popover)"
        >
          <PopoverPrimitive.Popup
            ref={floatRef}
            onKeyDown={(event) => {
              if (isImeComposing(event) || event.key !== 'Escape') return;
              event.preventDefault();
              event.stopPropagation();
              dismiss();
            }}
            initialFocus={false}
            finalFocus={false}
            role={boxOpen ? undefined : 'toolbar'}
            aria-label={boxOpen ? t('引用这段话') : t('选中文字的操作')}
            data-slot="popover-content"
            data-selection-reply-composer={boxOpen ? '' : undefined}
            data-testid={boxOpen ? 'selection-quote-box' : 'selection-reply-bar'}
            data-source={target.sourceMessageId}
            data-out-of-view={inView ? undefined : ''}
            className={cn(
              boxOpen
                ? cn(
                    BOX_CLS,
                    multiline
                      ? 'items-end rounded-(--radius-card) py-1.5'
                      : 'items-center rounded-full py-1',
                  )
                : PILL_CLS,
              'data-out-of-view:pointer-events-none data-out-of-view:opacity-0',
            )}
          >
            {boxOpen ? (
              <>
                <TextQuote
                  aria-hidden
                  strokeWidth={1.75}
                  className={cn('size-3.5 flex-none text-content-faint', multiline && 'my-1.5')}
                />
                <Textarea
                  data-testid="selection-quote-input"
                  data-compose-target=""
                  aria-label={t('针对这段话说点什么')}
                  placeholder={t('回复…')}
                  rows={1}
                  ref={focusInput}
                  value={text}
                  onChange={(event) => setText(event.target.value)}
                  onCopy={onBoxCopy}
                  onKeyDown={onBoxKey}
                  className="max-h-24 min-h-5 flex-1 resize-none border-0 bg-transparent py-0.5 pr-0 pl-0.5 text-ui leading-5 text-foreground placeholder:text-content-faint shadow-none outline-hidden focus-visible:ring-0 md:text-ui dark:bg-transparent"
                />
                <IconTooltip
                  label={t('回车加入消息 · ⌘回车直接发送')}
                  trigger={
                    <Button
                      type="button"
                      variant={hasText ? 'primary' : 'secondary'}
                      size="icon"
                      data-testid="selection-quote-submit"
                      aria-label={t('加入消息')}
                      className="size-7 flex-none cursor-pointer rounded-full [&_svg:not([class*='size-'])]:size-3.5"
                      onMouseDown={(event) => event.preventDefault()}
                      onClick={() => {
                        onAddQuote(draft, text.trim());
                        dismiss();
                      }}
                    />
                  }
                >
                  <ArrowUp aria-hidden className="size-4" />
                </IconTooltip>
              </>
            ) : (
              <Button
                variant="ghost"
                data-testid="selection-quote"
                className={cn(PILL_BUTTON_CLS, 'px-3')}
                onMouseDown={(event) => event.preventDefault()}
                onClick={openBox}
              >
                <TextQuote aria-hidden strokeWidth={1.75} className="size-4" />
                {t('引用')}
              </Button>
            )}
          </PopoverPrimitive.Popup>
        </PopoverPrimitive.Positioner>
      </PopoverPrimitive.Portal>
    </Popover>
  );
}
