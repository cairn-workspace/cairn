import { COMPOSER_HISTORY_LIMIT } from '@cairn/shared';
import type {
  ChangeEvent,
  ClipboardEvent,
  Dispatch,
  KeyboardEvent,
  MutableRefObject,
  RefObject,
  SetStateAction,
} from 'react';
import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { toast } from '../components/ui/toaster.js';
import { useUnsavedDraftGuard } from '../hooks/use-unsaved-draft-guard.js';
import { useI18n } from '../i18n/provider.js';
import { type CompositionGuard, createCompositionGuard, isImeComposing } from '../lib/ime.js';
import { reportFailedSend } from '../lib/report-failed-send.js';
import {
  type AttachmentOrder,
  createAttachmentOrder,
  mergeStrip,
  type StripSlot,
  settledSlots,
} from './attachment-order.js';
import {
  createPastedNameCounter,
  filesFromClipboardData,
  joinDraft,
  type PastedNameCounter,
  type PendingAttachment,
  preparePastedFiles,
  splitDraft,
  takeAttachmentErrorReason,
} from './attachment-paste.js';
import {
  type CompletionRange,
  completionKeyIntent,
  detectCompletionToken,
  MENTION_COMPLETION_SPEC,
} from './completion.js';
import {
  caretOnFirstLine,
  caretOnLastLine,
  type HistoryCursor,
  mergeHistory,
  stepHistory,
} from './composer-history.js';
import {
  createMentionRegistry,
  insertMentionDisplay,
  type MentionRegistry,
  toDisplay,
  toWire,
} from './mention-display.js';
import {
  buildInlineRows,
  type FileMentionEntry,
  type InlineCompletionRow,
  insertFileText,
  type MentionGroups,
  type MentionToken,
} from './mention-token.js';
import {
  applyOrderedListBackspace,
  applyOrderedListEnter,
  findListMarkers,
  lineStartAt,
} from './ordered-list.js';
import { type TrackedAttachment, usePendingAttachments } from './pending-attachments.js';
import { plainSelection, setPlainSelection } from './plain-editor.js';
import { readPlainValue } from './plain-text.js';

export interface ComposerWireOptions {
  editable?: boolean;
  draft?: string;
  onDraftChange?: (next: string) => void;
  draftPersisted?: boolean;
  onSend?: (text: string) => void | Promise<void>;
  onQueue?: (text: string) => void | Promise<void>;
  onStopAndSend?: (text: string) => void | Promise<void>;
  onAttachment?: (files: File[]) => string[] | Promise<string[]>;
  /** Why this composer takes no attachments: a pasted file is refused with this line. */
  attachBlocked?: string;
  mentionGroups?: MentionGroups;
  mentionFiles?: FileMentionEntry[];
  stop?: {
    available: boolean;
    onStop?: () => void;
  };
  onPickProject?: (project: { id: string; label: string }) => void;
  sendEmpty?: boolean;
  history?: readonly string[];
}

export interface ComposerWire {
  draft: string;
  setDraft: Dispatch<SetStateAction<string>>;
  tokens: string[];
  removeToken: (index: number) => void;
  send: () => void;
  queue: () => void;
  handleValueChange: (next: string, composing: boolean) => void;
  handleKeyDown: (event: KeyboardEvent<HTMLDivElement>) => void;
  handleCaretMoved: () => void;
  handleCompositionStart: () => void;
  handleCompositionEnd: () => void;
  handleCompositionCancel: () => void;
  suppressedListLines: ReadonlySet<number> | null;
  handleBlur: () => void;
  editorRef: MutableRefObject<HTMLDivElement | null>;
  fileInputRef: RefObject<HTMLInputElement | null>;
  openFilePicker: () => void;
  attachFiles: (files: File[]) => void;
  dismissPending: (uid: string) => void;
  attaching: boolean;
  pendingAttachments: PendingAttachment[];
  attachmentSlots: StripSlot<PendingAttachment>[];
  localPreviews: Record<string, string>;
  onPickFiles: (event: ChangeEvent<HTMLInputElement>) => void;
  handlePaste: (event: ClipboardEvent<HTMLDivElement>) => void;
  inlineOpen: boolean;
  inlineCaret: number | null;
  inlineQuery: string;
  inlineRows: InlineCompletionRow[];
  inlineHighlight: number | null;
  setInlineHighlight: (index: number | null) => void;
  inlineListboxId: string;
  inlineListboxRef: RefObject<HTMLDivElement | null>;
  acceptInlineRow: (row: InlineCompletionRow) => void;
  mentionRegistry: MentionRegistry;
}

function sameRange(a: CompletionRange, b: CompletionRange): boolean {
  return a.start === b.start && a.end === b.end && a.query === b.query;
}

export function useComposerWire(options: ComposerWireOptions): ComposerWire {
  const {
    editable = false,
    draft: draftProp,
    onDraftChange,
    draftPersisted = false,
    onSend,
    onQueue,
    onStopAndSend,
    onAttachment,
    attachBlocked,
    mentionGroups,
    mentionFiles,
    stop: stopOptions,
    onPickProject,
    sendEmpty = false,
    history,
  } = options;

  const { t } = useI18n();
  const [internalDraft, setInternalDraft] = useState('');
  const controlled = draftProp !== undefined && onDraftChange !== undefined;
  const staticFace = draftProp !== undefined && onDraftChange === undefined;
  const wireDraft = controlled || staticFace ? (draftProp as string) : internalDraft;
  const registryRef = useRef<MentionRegistry | null>(null);
  if (registryRef.current === null) registryRef.current = createMentionRegistry();
  const registry = registryRef.current;
  const orderRef = useRef<AttachmentOrder | null>(null);
  if (orderRef.current === null) orderRef.current = createAttachmentOrder();
  const order = orderRef.current;
  const [localPreviews, setLocalPreviews] = useState<Record<string, string>>({});
  const localPreviewsRef = useRef<Record<string, string>>({});
  localPreviewsRef.current = localPreviews;
  const previewUrlsRef = useRef<Set<string>>(new Set());
  const releasePreview = (token: string) => {
    const url = localPreviewsRef.current[token];
    if (url === undefined) return;
    const stillUsed = Object.entries(localPreviewsRef.current).some(
      ([line, other]) => line !== token && other === url,
    );
    if (!stillUsed) {
      URL.revokeObjectURL(url);
      previewUrlsRef.current.delete(url);
    }
    setLocalPreviews((current) => {
      const next = { ...current };
      delete next[token];
      return next;
    });
  };
  const adoptPreview = (lines: string[], url: string | null) => {
    if (url === null) return;
    previewUrlsRef.current.add(url);
    setLocalPreviews((current) => {
      const next = { ...current };
      for (const line of lines) next[line] = url;
      return next;
    });
  };
  useEffect(
    () => () => {
      for (const url of previewUrlsRef.current) URL.revokeObjectURL(url);
    },
    [],
  );
  const fullDraft = useMemo(() => toDisplay(wireDraft, registry), [wireDraft, registry]);
  const { tokens, text: draft } = useMemo(() => splitDraft(fullDraft), [fullDraft]);
  const writeFull = (display: string) => {
    if (staticFace) return;
    fullDraftRef.current = display;
    const parts = splitDraft(display);
    for (const token of parts.tokens) order.seqOfToken(token);
    for (const token of tokensRef.current) {
      if (parts.tokens.includes(token)) continue;
      order.forget(token);
      releasePreview(token);
    }
    draftRef.current = parts.text;
    tokensRef.current = parts.tokens;
    const wire = toWire(display, registry);
    if (controlled) (onDraftChange as (value: string) => void)(wire);
    else setInternalDraft(wire);
  };
  const setDraft: Dispatch<SetStateAction<string>> = (next) => {
    const text = typeof next === 'function' ? next(draftRef.current) : next;
    writeFull(joinDraft(tokensRef.current, text));
  };
  const removeToken = (index: number) => {
    writeFull(
      joinDraft(
        tokensRef.current.filter((_, i) => i !== index),
        draftRef.current,
      ),
    );
  };

  const prevWireDraftRef = useRef(wireDraft);
  const draftRef = useRef(draft);
  const tokensRef = useRef(tokens);
  const fullDraftRef = useRef(fullDraft);
  if (wireDraft !== prevWireDraftRef.current) {
    prevWireDraftRef.current = wireDraft;
    draftRef.current = draft;
    tokensRef.current = tokens;
    fullDraftRef.current = fullDraft;
  }
  const editorRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const inlineListboxRef = useRef<HTMLDivElement | null>(null);
  const [attaching, setAttaching] = useState(false);
  const {
    pending: pendingAttachments,
    track: trackPending,
    settle: settlePending,
    discard: discardPending,
    fail: failPending,
    clearFailed: clearFailedPending,
  } = usePendingAttachments();
  const attachmentSlots = useMemo(
    () => mergeStrip(settledSlots(tokens, order.seqOfToken), pendingAttachments),
    [tokens, pendingAttachments, order],
  );

  const [inlineRange, setInlineRange] = useState<CompletionRange | null>(null);
  const inlineRangeRef = useRef<CompletionRange | null>(null);
  const dismissedRangeRef = useRef<CompletionRange | null>(null);
  const [inlineHighlight, setInlineHighlight] = useState<number | null>(null);
  const inlineListboxId = useId();
  const entityCount =
    (mentionGroups?.agent.length ?? 0) +
    (mentionGroups?.skill.length ?? 0) +
    (mentionGroups?.project.length ?? 0) +
    (mentionGroups?.machine.length ?? 0);
  const fileCount = mentionFiles?.length ?? 0;
  const inlineOpen = inlineRange !== null && entityCount + fileCount > 0;

  const pastedNameCounterRef = useRef<PastedNameCounter | null>(null);
  if (pastedNameCounterRef.current === null)
    pastedNameCounterRef.current = createPastedNameCounter();
  const attachInFlightRef = useRef(0);

  const applyRange = useCallback((next: CompletionRange | null) => {
    const prev = inlineRangeRef.current;
    if (prev === next) return;
    if (prev !== null && next !== null && sameRange(prev, next)) return;
    if (next !== null) {
      const dismissed = dismissedRangeRef.current;
      if (dismissed !== null) {
        if (sameRange(dismissed, next)) return;
        dismissedRangeRef.current = null;
      }
    }
    inlineRangeRef.current = next;
    setInlineRange(next);
    setInlineHighlight(null);
  }, []);

  const closeInline = useCallback(() => {
    applyRange(null);
  }, [applyRange]);

  const reevaluate = useCallback(() => {
    if (!editable) return;
    const field = editorRef.current;
    if (field == null) return;
    const value = readPlainValue(field);
    const caret = plainSelection(field)?.end ?? value.length;
    applyRange(detectCompletionToken(value, caret, MENTION_COMPLETION_SPEC));
  }, [editable, applyRange]);

  const reevaluateFromChange = useCallback(() => {
    dismissedRangeRef.current = null;
    reevaluate();
  }, [reevaluate]);

  const inlineRows: InlineCompletionRow[] = useMemo(() => {
    if (inlineRange === null || mentionGroups == null) return [];
    return buildInlineRows(inlineRange.query, mentionGroups, mentionFiles);
  }, [inlineRange, mentionGroups, mentionFiles]);

  const escapeAt = useRef<number | null>(null);
  const fallbackGuardRef = useRef<CompositionGuard | null>(null);
  const fallbackGuard = useCallback(() => {
    if (fallbackGuardRef.current === null) fallbackGuardRef.current = createCompositionGuard();
    return fallbackGuardRef.current;
  }, []);
  const [suppressedListLines, setSuppressedListLines] = useState<ReadonlySet<number> | null>(null);
  const resetComposition = useCallback(() => {
    fallbackGuard().onBlur();
    setSuppressedListLines(null);
  }, [fallbackGuard]);
  const sending = useRef(false);
  const sentRef = useRef<string[]>([]);
  const historyCursorRef = useRef<HistoryCursor | null>(null);
  const rememberSent = (text: string) => {
    historyCursorRef.current = null;
    if (text !== '')
      sentRef.current = mergeHistory([text], sentRef.current, COMPOSER_HISTORY_LIMIT);
  };
  const sendAfterUploadRef = useRef<typeof onSend>(undefined);
  const uploadFailedRef = useRef(false);
  const submit = (callback: typeof onSend) => {
    if (attachInFlightRef.current > 0) {
      sendAfterUploadRef.current = callback;
      return;
    }
    if (sending.current) return;
    const fullDraft = fullDraftRef.current;
    const text = toWire(fullDraft, registry).trim();
    if (!editable) {
      callback?.(text);
      return;
    }
    if ((text === '' && !sendEmpty) || callback === undefined) return;
    let result: ReturnType<typeof callback>;
    try {
      result = callback(text);
    } catch (error) {
      reportFailedSend(error, null);
      return;
    }
    if (result instanceof Promise) {
      sending.current = true;
      void result
        .then(() => {
          clearFailedPending();
          rememberSent(text);
          if (fullDraftRef.current === fullDraft) writeFull('');
        })
        .catch((error) => {
          setTimeout(() => reportFailedSend(error, error), 0);
        })
        .finally(() => {
          sending.current = false;
        });
    } else {
      clearFailedPending();
      rememberSent(text);
      writeFull('');
    }
  };

  const send = () => submit(onSend);
  const queue = () => submit(onQueue);

  const openFilePicker = () => fileInputRef.current?.click();

  const runAttachment = (files: File[], also?: () => void) => {
    const delegate = onAttachment;
    if (!delegate) {
      also?.();
      return;
    }
    if (attachInFlightRef.current === 0) uploadFailedRef.current = false;
    attachInFlightRef.current += 1;
    setAttaching(true);
    const tracked = trackPending(files, order.nextSeqAfter(tokensRef.current, files.length));
    const uploadOne = async (file: File, slot: TrackedAttachment) => {
      const tokens = await Promise.resolve(delegate([file])).catch((err: unknown) => {
        console.error('attachment delegate failed', err);
        return [] as string[];
      });
      if (tokens.length === 0) {
        uploadFailedRef.current = true;
        failPending(slot.uid, takeAttachmentErrorReason(file));
        return;
      }
      writeFull(joinDraft(order.insertAt(tokensRef.current, slot.seq, tokens), draftRef.current));
      adoptPreview(tokens, slot.previewUrl);
      settlePending([slot.uid]);
    };
    void Promise.all(
      files.map((file, index) => uploadOne(file, tracked[index] as TrackedAttachment)),
    ).finally(() => {
      attachInFlightRef.current = Math.max(0, attachInFlightRef.current - 1);
      if (attachInFlightRef.current === 0) setAttaching(false);
      also?.();
      const deferred = sendAfterUploadRef.current;
      if (attachInFlightRef.current === 0 && deferred !== undefined) {
        sendAfterUploadRef.current = undefined;
        if (!uploadFailedRef.current) submit(deferred);
      }
    });
  };

  const onPickFiles = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = '';
    if (files.length === 0) return;
    runAttachment(files);
  };

  const handlePaste = (event: ClipboardEvent<HTMLDivElement>) => {
    if (!onAttachment && attachBlocked === undefined) return;
    const files = filesFromClipboardData(event.clipboardData);
    if (files.length === 0) return;
    event.preventDefault();
    if (!onAttachment) {
      toast(attachBlocked);
      return;
    }
    closeInline();
    const counter = pastedNameCounterRef.current as PastedNameCounter;
    counter.begin(draftRef.current.trim() === '');
    runAttachment(preparePastedFiles(files, counter), () => counter.end());
  };

  const pendingInsertRef = useRef<{ value: string; caret: number } | null>(null);

  useLayoutEffect(() => {
    const pending = pendingInsertRef.current;
    if (pending == null) return;
    pendingInsertRef.current = null;
    if (pending.value !== draft) return;
    const field = editorRef.current;
    if (field == null) return;
    field.focus();
    setPlainSelection(field, pending.caret);
  }, [draft]);

  const applyTextInsert = (
    produce: (
      current: string,
      at: number,
      end: number | undefined,
    ) => { value: string; caret: number },
    range: CompletionRange | null,
  ) => {
    const field = editorRef.current;
    if (field == null) {
      setDraft((current) => produce(current, current.length, undefined).value);
      return;
    }
    const start =
      range !== null ? range.start : (plainSelection(field)?.start ?? readPlainValue(field).length);
    const replaceEnd = range !== null ? range.end : undefined;
    closeInline();
    pendingInsertRef.current = null;
    setDraft((current) => {
      const result = produce(current, start, replaceEnd);
      pendingInsertRef.current = { value: result.value, caret: result.caret };
      return result.value;
    });
  };

  const insertTokensAt = (tokens: MentionToken[], range: CompletionRange | null) => {
    if (tokens.length === 0) return;
    applyTextInsert((current, at, end) => {
      let value = current;
      let caret = at;
      let rest = end;
      for (const token of tokens) {
        const result = insertMentionDisplay(value, token, registry, caret, rest);
        value = result.value;
        caret = result.caret;
        rest = undefined;
      }
      return { value, caret };
    }, range);
  };

  const insertTokens = (tokens: MentionToken[]) => {
    insertTokensAt(tokens, inlineOpen ? inlineRangeRef.current : null);
  };

  const acceptInlineRow = (row: InlineCompletionRow) => {
    if (row.kind === 'file') {
      insertFile(row.label);
      return;
    }
    if (row.kind === 'project' && onPickProject !== undefined) {
      applyTextInsert(
        (current, at, end) => ({
          value: current.slice(0, at) + current.slice(end ?? at),
          caret: at,
        }),
        inlineOpen ? inlineRangeRef.current : null,
      );
      onPickProject({ id: row.id, label: row.label });
      return;
    }
    insertTokens([
      {
        kind: row.kind,
        id: row.id,
        label: row.label,
      },
    ]);
  };

  const insertFileAt = (path: string, range: CompletionRange | null) => {
    applyTextInsert((current, at, end) => insertFileText(current, path, at, end), range);
  };

  const insertFile = (path: string) => {
    insertFileAt(path, inlineOpen ? inlineRangeRef.current : null);
  };
  const handleValueChange = (next: string, composing: boolean) => {
    historyCursorRef.current = null;
    if (editorRef.current === null) fallbackGuard().onInput(composing);
    if (!composing) setSuppressedListLines(null);
    setDraft(next);
    if (!editable) return;
    reevaluateFromChange();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const isComposing =
      editorRef.current !== null
        ? isImeComposing(event, editorRef.current)
        : fallbackGuard().isComposingKeyDown(event);
    const intent = completionKeyIntent(
      { key: event.key, shiftKey: event.shiftKey, isComposing },
      { open: inlineOpen, highlight: inlineHighlight, matchCount: inlineRows.length },
    );
    if (intent.kind !== 'ignore') event.preventDefault();
    if (intent.kind === 'dismiss') {
      dismissedRangeRef.current = inlineRangeRef.current;
      closeInline();
      return;
    }
    if (intent.kind === 'navigate') {
      setInlineHighlight(intent.index);
      return;
    }
    if (intent.kind === 'accept') {
      const picked = inlineRows[intent.index];
      if (picked !== undefined) acceptInlineRow(picked);
      return;
    }
    if (
      (event.key === 'ArrowUp' || event.key === 'ArrowDown') &&
      editable &&
      !isComposing &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.shiftKey
    ) {
      const field = editorRef.current;
      const selection = field != null ? plainSelection(field) : null;
      if (field != null && selection !== null && selection.start === selection.end) {
        const value = readPlainValue(field);
        const older = event.key === 'ArrowUp';
        const cursor = historyCursorRef.current;
        const blank = value.trim() === '' && tokens.length === 0;
        const allowed = older
          ? caretOnFirstLine(value, selection.start) && (cursor !== null || blank)
          : cursor !== null && caretOnLastLine(value, selection.start);
        const step = allowed
          ? stepHistory(
              mergeHistory(sentRef.current, history ?? [], COMPOSER_HISTORY_LIMIT),
              cursor,
              fullDraftRef.current,
              older ? 'older' : 'newer',
            )
          : null;
        if (step !== null) {
          event.preventDefault();
          historyCursorRef.current = step.cursor;
          writeFull(step.cursor === null ? step.text : toDisplay(step.text, registry));
          return;
        }
      }
    }
    if (
      event.key === 'Escape' &&
      (isComposing || event.repeat) &&
      (stopOptions?.available || escapeAt.current !== null)
    ) {
      if (!isComposing) event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (event.key === 'Escape' && !isComposing && !event.repeat) {
      const now = Date.now();
      const hasDraft = draft.trim() !== '' || tokens.length > 0;
      const secondEscape = escapeAt.current !== null && now - escapeAt.current <= 1500;
      if (stopOptions?.available && stopOptions.onStop !== undefined) {
        event.preventDefault();
        event.stopPropagation();
        if (!hasDraft || secondEscape) {
          escapeAt.current = null;
          stopOptions.onStop();
          if (secondEscape && onStopAndSend !== undefined) submit(onStopAndSend);
          return;
        }
        escapeAt.current = now;
        toast(
          onStopAndSend !== undefined
            ? t('再按一次 Esc 停止并发送当前草稿')
            : t('再按一次 Esc 停止当前回复'),
        );
        return;
      }
      if (secondEscape && onStopAndSend !== undefined) {
        event.preventDefault();
        event.stopPropagation();
        escapeAt.current = null;
        submit(onStopAndSend);
        return;
      }
    } else if (event.key !== 'Escape') {
      escapeAt.current = null;
    }
    if (
      event.key === 'Backspace' &&
      !isComposing &&
      !event.metaKey &&
      !event.ctrlKey &&
      !event.altKey &&
      !event.shiftKey
    ) {
      const field = editorRef.current;
      const selection = field != null ? plainSelection(field) : null;
      if (field != null && selection !== null && selection.start === selection.end) {
        const cut = applyOrderedListBackspace(readPlainValue(field), selection.start);
        if (cut !== null) {
          event.preventDefault();
          pendingInsertRef.current = { value: cut.value, caret: cut.caret };
          setDraft(cut.value);
          return;
        }
      }
    }
    if (event.key === 'Enter' && !isComposing) {
      if (
        event.shiftKey &&
        event.metaKey !== true &&
        event.ctrlKey !== true &&
        event.altKey !== true
      ) {
        const field = editorRef.current;
        if (field != null) {
          const value = readPlainValue(field);
          const continued = applyOrderedListEnter(
            value,
            plainSelection(field)?.start ?? value.length,
          );
          if (continued !== null) {
            event.preventDefault();
            pendingInsertRef.current = { value: continued.value, caret: continued.caret };
            setDraft(continued.value);
            return;
          }
        }
        return;
      }
      if (!event.shiftKey) {
        event.preventDefault();
        submit((event.metaKey || event.ctrlKey) && onQueue !== undefined ? onQueue : onSend);
      }
    }
  };

  useEffect(() => {
    if (!inlineOpen) return;
    const onPointerDown = (event: PointerEvent) => {
      const target = event.target as Node | null;
      if (target == null) return;
      if (editorRef.current?.contains(target)) return;
      const box = inlineListboxRef.current;
      if (box?.contains(target)) return;
      closeInline();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    return () => document.removeEventListener('pointerdown', onPointerDown, true);
  }, [inlineOpen, closeInline]);

  const handleCompositionStart = useCallback(() => {
    if (editorRef.current === null) {
      fallbackGuard().onCompositionStart();
      return;
    }
    const field = editorRef.current;
    const value = readPlainValue(field);
    const start = lineStartAt(value, plainSelection(field)?.start ?? value.length);
    const hasMarker = findListMarkers(value).some((marker) => marker.lineStart === start);
    if (!hasMarker) setSuppressedListLines(new Set([start]));
  }, [fallbackGuard]);

  const handleCompositionEnd = useCallback(() => {
    if (editorRef.current === null) fallbackGuard().onCompositionEnd();
    setSuppressedListLines(null);
    reevaluate();
  }, [fallbackGuard, reevaluate]);

  const handleCompositionCancel = useCallback(() => {
    if (editorRef.current === null) fallbackGuard().onCompositionCancel();
    setSuppressedListLines(null);
    reevaluate();
  }, [fallbackGuard, reevaluate]);

  const handleBlur = useCallback(() => {
    closeInline();
    resetComposition();
  }, [closeInline, resetComposition]);

  useUnsavedDraftGuard(editable && !staticFace && !draftPersisted && wireDraft.trim() !== '');

  useEffect(() => {
    const onCompositionCancel = (event: Event) => {
      if (event.target === editorRef.current) {
        handleCompositionCancel();
      }
    };
    window.addEventListener('blur', resetComposition);
    document.addEventListener('visibilitychange', resetComposition);
    document.addEventListener('compositioncancel', onCompositionCancel, true);
    return () => {
      window.removeEventListener('blur', resetComposition);
      document.removeEventListener('visibilitychange', resetComposition);
      document.removeEventListener('compositioncancel', onCompositionCancel, true);
    };
  }, [resetComposition, handleCompositionCancel]);

  return {
    draft,
    setDraft,
    tokens,
    removeToken,
    send,
    queue,
    handleValueChange,
    handleKeyDown,
    handleCaretMoved: reevaluate,
    handleCompositionStart,
    handleCompositionEnd,
    handleCompositionCancel,
    suppressedListLines,
    handleBlur,
    editorRef,
    fileInputRef,
    openFilePicker,
    attachFiles: (files: File[]) => {
      if (files.length > 0) runAttachment(files);
    },
    dismissPending: (uid: string) => discardPending([uid]),
    attaching,
    pendingAttachments,
    attachmentSlots,
    localPreviews,
    onPickFiles,
    handlePaste,
    inlineOpen,
    inlineCaret: inlineRange?.start ?? null,
    inlineQuery: inlineRange?.query ?? '',
    inlineRows,
    inlineHighlight,
    setInlineHighlight,
    inlineListboxId,
    inlineListboxRef,
    acceptInlineRow,
    mentionRegistry: registry,
  };
}
