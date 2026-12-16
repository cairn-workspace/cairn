import { Popover as PopoverPrimitive } from '@base-ui/react/popover';
import { TextQuote } from 'lucide-react';
import {
  type RefObject,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { Button } from '../components/ui/button.js';
import { Kbd } from '../components/ui/kbd.js';
import { Popover } from '../components/ui/popover.js';
import { useI18n } from '../i18n/provider.js';
import { keyLabel, useKeyCommand } from '../keymap/keymap.js';
import { blockingLayerOpen, cancelDialogEscape } from '../overlay/hotkeys.js';
import { REPLY_SOURCE_ATTR, type ReplyQuoteDraft } from './reply-source-highlight.js';
import {
  claimSelectionHintShow,
  createSelectionTracker,
  recordSelectionShortcutUse,
  replyableText,
  type SelectionHintStorage,
  type SelectionInputMode,
  scrolledAway,
} from './selection-reply-model.js';

interface Target {
  range: Range;
  sourceMessageId: string;
  text: string;
}

interface ActiveSelection {
  target: Target;
  mode: SelectionInputMode;
  showHint: boolean;
}

const HINT_CLS =
  'pointer-events-none z-(--z-dialog) inline-flex items-center gap-1.5 rounded-(--radius-control) bg-tooltip px-2.5 py-1 text-caption font-normal text-content-secondary shadow-(--popover-edge) outline-hidden select-none';
const HINT_KBD_CLS =
  'h-auto! min-w-0! rounded-none! bg-transparent! px-0! font-sans text-caption font-medium text-popover-foreground';
const TOUCH_PILL_CLS =
  'z-(--z-dialog) flex h-8 items-center rounded-full bg-popover p-0.5 text-popover-foreground shadow-(--popover-edge) outline-hidden select-none';
const TOUCH_BUTTON_CLS =
  'relative h-7 cursor-pointer gap-1 rounded-full border-0 px-2.5 text-ui font-medium text-foreground after:absolute after:-inset-2 hover:bg-menu-hover hover:text-foreground focus-visible:outline-2 focus-visible:outline-(--focus-ring) dark:hover:bg-menu-hover [&_svg]:text-content-secondary';

const INTERACTIVE_TARGET = 'button, a[href], [role="button"], [role="menuitem"], [role="option"]';

function localHintStorage(): SelectionHintStorage | null {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
}

function initialInputMode(): SelectionInputMode {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return 'keyboard';
  return window.matchMedia('(hover: none) and (pointer: coarse)').matches ? 'touch' : 'keyboard';
}

function isInteractiveEventTarget(event: KeyboardEvent | null): boolean {
  return (
    event !== null &&
    event.target instanceof HTMLElement &&
    event.target.closest(INTERACTIVE_TARGET) !== null
  );
}

function sourceOf(node: Node, container: HTMLElement): HTMLElement | null {
  const element = node instanceof HTMLElement ? node : node.parentElement;
  const source = element?.closest<HTMLElement>(`[${REPLY_SOURCE_ATTR}]`) ?? null;
  return source !== null && container.contains(source) ? source : null;
}

function targetOf(container: HTMLElement): Target | null {
  const selection = container.ownerDocument.getSelection();
  if (selection === null || selection.rangeCount === 0 || selection.isCollapsed) return null;
  const range = selection.getRangeAt(0);
  const start = sourceOf(range.startContainer, container);
  if (start === null || start !== sourceOf(range.endContainer, container)) return null;
  const sourceMessageId = start.getAttribute(REPLY_SOURCE_ATTR);
  const text = replyableText(selection.toString());
  if (sourceMessageId === null || sourceMessageId === '' || text === null) return null;
  return { range: range.cloneRange(), sourceMessageId, text };
}

function draftOf(target: Target): ReplyQuoteDraft {
  return {
    sourceMessageId: target.sourceMessageId,
    quote: target.text,
    range: target.range.cloneRange(),
  };
}

export function SelectionReply({
  containerRef,
  enabled,
  onAddQuote,
  onSendQuote,
}: {
  containerRef: RefObject<HTMLElement | null>;
  enabled: boolean;
  onAddQuote: (draft: ReplyQuoteDraft) => void;
  onSendQuote: (draft: ReplyQuoteDraft) => void;
}) {
  const { t } = useI18n();
  const [active, setActive] = useState<ActiveSelection | null>(null);
  const activeRef = useRef<ActiveSelection | null>(null);
  const scrolledPastRef = useRef(false);
  const floatRef = useRef<HTMLDivElement | null>(null);

  const updateTarget = useCallback((next: Target | null, mode: SelectionInputMode) => {
    scrolledPastRef.current = false;
    if (next === null) {
      activeRef.current = null;
      setActive(null);
      return;
    }
    const current = activeRef.current;
    let showHint = false;
    if (mode === 'keyboard') {
      showHint =
        current !== null && current.mode === 'keyboard'
          ? current.showHint
          : claimSelectionHintShow(localHintStorage());
    }
    const nextActive: ActiveSelection = { target: next, mode, showHint };
    activeRef.current = nextActive;
    setActive(nextActive);
  }, []);

  const dismiss = useCallback(() => {
    containerRef.current?.ownerDocument.getSelection()?.removeAllRanges();
    scrolledPastRef.current = false;
    activeRef.current = null;
    setActive(null);
  }, [containerRef]);

  const resolveKeyboardTarget = useCallback((): Target | null => {
    if (scrolledPastRef.current) return null;
    if (activeRef.current !== null) return activeRef.current.target;
    const container = containerRef.current;
    return container === null ? null : targetOf(container);
  }, [containerRef]);

  useEffect(() => {
    const container = containerRef.current;
    if (!enabled || container === null) {
      scrolledPastRef.current = false;
      activeRef.current = null;
      setActive(null);
      return;
    }
    const doc = container.ownerDocument;
    const tracker = createSelectionTracker({
      targetOf: () => targetOf(container),
      setTarget: updateTarget,
      initialMode: initialInputMode(),
      timers: window,
    });
    const onSelectionChange = () => {
      scrolledPastRef.current = false;
      const selection = doc.getSelection();
      tracker.selectionChange(selection === null || selection.isCollapsed);
    };
    const onPointerDown = (event: PointerEvent) => {
      const insideFloating = floatRef.current?.contains(event.target as Node) === true;
      tracker.pointerDown(event.pointerType, insideFloating);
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
  }, [enabled, containerRef, updateTarget]);

  const handleQuoteKey = useCallback(
    (event: KeyboardEvent | null) => {
      if (blockingLayerOpen() || isInteractiveEventTarget(event)) return false;
      const target = resolveKeyboardTarget();
      if (target === null) return false;
      recordSelectionShortcutUse(localHintStorage());
      onAddQuote(draftOf(target));
      dismiss();
      return undefined;
    },
    [resolveKeyboardTarget, onAddQuote, dismiss],
  );

  const handleSendKey = useCallback(
    (event: KeyboardEvent | null) => {
      if (blockingLayerOpen() || isInteractiveEventTarget(event)) return false;
      const target = resolveKeyboardTarget();
      if (target === null) return false;
      recordSelectionShortcutUse(localHintStorage());
      onSendQuote(draftOf(target));
      dismiss();
      return undefined;
    },
    [resolveKeyboardTarget, onSendQuote, dismiss],
  );

  const handleDismissKey = useCallback(() => {
    if (blockingLayerOpen()) return false;
    const target = resolveKeyboardTarget();
    if (target === null) return false;
    dismiss();
    return undefined;
  }, [resolveKeyboardTarget, dismiss]);

  useKeyCommand('selection.quote', handleQuoteKey, enabled);
  useKeyCommand('selection.send', handleSendKey, enabled);
  useKeyCommand('selection.dismiss', handleDismissKey, enabled);

  useLayoutEffect(() => {
    if (active === null) return;
    const shownTop = active.target.range.getBoundingClientRect().top;
    let frame: number | null = null;
    const onMove = () => {
      if (frame !== null) return;
      frame = window.requestAnimationFrame(() => {
        frame = null;
        if (scrolledAway(shownTop, active.target.range.getBoundingClientRect().top)) {
          scrolledPastRef.current = true;
          activeRef.current = null;
          setActive(null);
        }
      });
    };
    window.addEventListener('scroll', onMove, { capture: true, passive: true });
    return () => {
      if (frame !== null) window.cancelAnimationFrame(frame);
      window.removeEventListener('scroll', onMove, { capture: true });
    };
  }, [active]);

  const virtualAnchor = useMemo(
    () =>
      active === null
        ? null
        : {
            getBoundingClientRect: () => active.target.range.getBoundingClientRect(),
          },
    [active],
  );

  if (active === null || virtualAnchor === null) return null;
  if (active.mode === 'keyboard' && !active.showHint) return null;

  const isTouch = active.mode === 'touch';
  return (
    <Popover open onOpenChange={(_open, details) => cancelDialogEscape(details)}>
      <PopoverPrimitive.Portal>
        <PopoverPrimitive.Positioner
          anchor={virtualAnchor}
          positionMethod="fixed"
          side="top"
          align="center"
          sideOffset={8}
          collisionPadding={12}
          className={
            isTouch ? 'isolate z-(--z-dialog)' : 'pointer-events-none isolate z-(--z-dialog)'
          }
        >
          {isTouch ? (
            <PopoverPrimitive.Popup
              ref={floatRef}
              initialFocus={false}
              finalFocus={false}
              role="toolbar"
              aria-label={t('选中文字的操作')}
              data-slot="popover-content"
              data-testid="selection-touch-quote-bar"
              data-source={active.target.sourceMessageId}
              className={TOUCH_PILL_CLS}
            >
              <Button
                variant="ghost"
                size="sm"
                data-testid="selection-quote"
                className={TOUCH_BUTTON_CLS}
                onPointerDown={(event) => event.preventDefault()}
                onMouseDown={(event) => event.preventDefault()}
                onClick={() => {
                  onAddQuote(draftOf(active.target));
                  dismiss();
                }}
              >
                <TextQuote aria-hidden strokeWidth={1.75} className="size-4" />
                {t('引用')}
              </Button>
            </PopoverPrimitive.Popup>
          ) : (
            <PopoverPrimitive.Popup
              ref={floatRef}
              initialFocus={false}
              finalFocus={false}
              role="status"
              aria-live="polite"
              data-slot="popover-content"
              data-testid="selection-quote-hint"
              data-source={active.target.sourceMessageId}
              className={HINT_CLS}
            >
              <span className="inline-flex items-center gap-1">
                <Kbd className={HINT_KBD_CLS}>{keyLabel('selection.quote')}</Kbd>
                <span>{t('引用')}</span>
              </span>
              <span aria-hidden className="text-content-faint">
                ·
              </span>
              <span className="inline-flex items-center gap-1">
                <Kbd className={HINT_KBD_CLS}>{keyLabel('selection.send')}</Kbd>
                <span>{t('发送')}</span>
              </span>
            </PopoverPrimitive.Popup>
          )}
        </PopoverPrimitive.Positioner>
      </PopoverPrimitive.Portal>
    </Popover>
  );
}
