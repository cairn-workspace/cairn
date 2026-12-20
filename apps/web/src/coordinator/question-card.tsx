import {
  ASK_USER_ANSWER_MAX_ATTACHMENTS,
  type AskUserAnswer,
  attachmentExtOf,
  IMAGE_ATTACHMENT_ACCEPT,
  isImageAttachmentExt,
  stripAllRecommendations,
} from '@cairn/shared';
import { cn } from 'cn';
import { ArrowUp, Check, ChevronLeft, ChevronRight, ImagePlus, Pencil } from 'lucide-react';
import {
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type KeyboardEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { MediaGalleryScope, MediaItemScope } from '../board/artifact/media-gallery.js';
import { mediaKindOf } from '../board/file-pane.js';
import { FileTile } from '../board/file-tile.js';
import { ComposerAttachmentTile } from '../components/composer-attachment-tile.js';
import { IconTooltip } from '../components/icon-tooltip.js';
import { Button } from '../components/ui/button.js';
import { Input } from '../components/ui/input.js';
import { RingSpinner } from '../components/ui/ring-spinner.js';
import { toast } from '../components/ui/toaster.js';
import { ChatMarkdown } from '../detail/chat-markdown.js';
import { useI18n } from '../i18n/provider.js';
import { isImeComposing } from '../lib/ime.js';
import {
  createPastedNameCounter,
  filesFromClipboardData,
  type PastedNameCounter,
  type PendingAttachment,
  parseAttachmentTokens,
  pastedImageExt,
  preparePastedFiles,
  takeAttachmentErrorReason,
} from '../overlay/attachment-paste.js';
import { carriesFiles } from '../overlay/file-drop.js';
import { ApprovalCard } from './approval-card.js';
import { approvalCardOf, approvalChoiceLabel, isApprovalRequest } from './approval-card-model.js';
import { SEND_BTN_CLS } from './composer-surface.js';
import {
  applyQuestionPick,
  draftAttachmentsOf,
  emptyQuestionDrafts,
  type QuestionDraft,
  questionDraftComplete,
  questionDraftStore,
  questionSubmitStore,
  replaceQuestionDraft,
  withDraftAttachments,
} from './question-drafts.js';
import {
  type ChiefQuestionItem,
  type ChiefQuestionPrompt,
  recommendedFirst,
} from './question-item.js';
import { questionState } from './question-state.js';

export interface PinnedAttachment {
  step: number;
  token: string;
  remove: () => void;
}

const NO_PINNED: readonly PinnedAttachment[] = [];

export interface QuestionCardProps {
  item: ChiefQuestionItem;
  pinned?: readonly PinnedAttachment[];
  onAnswer?: (input: { requestId: string; answers: AskUserAnswer[] }) => void;
  onCancel?: (requestId: string) => unknown;
  onAttach?: ((files: File[]) => string[] | Promise<string[]>) | undefined;
  draftKey?: string;
  footer?: ReactNode;
  enter?: boolean;
}

// The go button is the composer's send in its enabled form: the accent plate.
const GO_CLS = cn(SEND_BTN_CLS, 'ml-0 pointer-coarse:size-11');

// The composer's material (Rex L2): options are rows grouped by space, with no lines between them or above the foot.
const CARD_CLS =
  'flex max-h-[min(60dvh,560px)] min-h-0 w-full flex-col overflow-hidden rounded-(--radius-card) border border-border bg-card shadow-(--e1)';

const ICON_BTN_CLS =
  'size-6 rounded-(--radius-control) p-0 text-content-secondary hover:bg-(--menu-hover) hover:text-foreground disabled:text-content-faint disabled:opacity-100 pointer-coarse:size-11';

const ROW_CLS =
  'relative grid min-h-10 w-full grid-cols-[24px_minmax(0,1fr)] items-center gap-x-3 rounded-(--radius-control) p-2 text-left pointer-coarse:min-h-11';

const ROW_BUTTON_CLS =
  'h-auto cursor-pointer justify-items-stretch border-0 font-normal whitespace-normal disabled:cursor-default disabled:opacity-100';

const OTHER_INPUT_CLS =
  'h-6 pointer-coarse:h-7 -ml-0.5 border-0 bg-transparent py-0 pr-0 pl-0.5 outline-hidden text-ui text-foreground shadow-none placeholder:text-content-secondary focus-visible:ring-0 disabled:bg-transparent disabled:opacity-100 md:text-ui dark:bg-transparent dark:disabled:bg-transparent';

const KEY_CLS =
  'grid size-6 place-items-center rounded-(--radius-control) bg-secondary text-ui text-content-secondary tabular-nums';

const SKIP_CLS = 'flex-none font-normal text-content-secondary pointer-coarse:h-11';

function withPinned(drafts: QuestionDraft[], pinned: readonly PinnedAttachment[]): QuestionDraft[] {
  if (pinned.length === 0) return drafts;
  return drafts.map((draft, index) => {
    const own = draftAttachmentsOf(draft);
    const extra = pinned
      .filter((pin) => Math.min(pin.step, drafts.length - 1) === index && !own.includes(pin.token))
      .map((pin) => pin.token);
    return extra.length === 0
      ? draft
      : withDraftAttachments(draft, [...own, ...extra].slice(0, ASK_USER_ANSWER_MAX_ATTACHMENTS));
  });
}

function withoutPinned(
  drafts: QuestionDraft[],
  pinned: readonly PinnedAttachment[],
): QuestionDraft[] {
  if (pinned.length === 0) return drafts;
  const tokens = new Set(pinned.map((pin) => pin.token));
  return drafts.map((draft) => {
    const own = draftAttachmentsOf(draft);
    const kept = own.filter((token) => !tokens.has(token));
    return kept.length === own.length ? draft : withDraftAttachments(draft, kept);
  });
}

function useQuestionDrafts(
  item: ChiefQuestionItem,
  questions: ChiefQuestionPrompt[],
  draftKey: string | undefined,
  pinned: readonly PinnedAttachment[],
) {
  const stored = useSyncExternalStore(
    questionDraftStore.subscribe,
    () => {
      if (draftKey === undefined) return null;
      const record = questionDraftStore.get(draftKey);
      return record !== undefined && record.drafts.length === questions.length ? record : null;
    },
    () => null,
  );
  const [local, setLocal] = useState(() => ({ drafts: emptyQuestionDrafts(questions), step: 0 }));
  const ownDrafts = stored?.drafts ?? local.drafts;
  const drafts = useMemo(() => withPinned(ownDrafts, pinned), [ownDrafts, pinned]);
  const step = stored?.step ?? local.step;
  useEffect(() => {
    if (draftKey !== undefined && item.status !== 'pending') questionDraftStore.clear(draftKey);
  }, [draftKey, item.status]);
  const commit = (nextDrafts: QuestionDraft[], nextStep: number) => {
    const own = withoutPinned(nextDrafts, pinned);
    if (draftKey !== undefined) questionDraftStore.set(draftKey, { drafts: own, step: nextStep });
    else setLocal({ drafts: own, step: nextStep });
  };
  return { drafts, step, commit };
}

function OptionLabel({
  label,
  description,
  recommended,
}: {
  label: string;
  description: string | null;
  recommended: boolean;
}) {
  const { t } = useI18n();
  return (
    <span className="flex min-w-0 flex-col">
      <span className="text-ui text-foreground wrap-anywhere">
        {label}
        {recommended && (
          <span
            data-testid="chief-question-recommended"
            className="ml-1.5 text-ui whitespace-nowrap text-content-secondary"
          >
            {t('推荐')}
          </span>
        )}
      </span>
      {description !== null && (
        <span
          data-testid="chief-question-option-description"
          className="text-ui text-pretty text-content-secondary wrap-anywhere"
        >
          {description}
        </span>
      )}
    </span>
  );
}

function CheckBox({ on }: { on: boolean }) {
  return (
    <span
      aria-hidden
      data-slot="dock-check"
      className={cn(
        'm-1 grid size-4 place-items-center rounded-(--radius-mark) transition-colors duration-(--dur-fast) ease-(--ease-out-strong)',
        on
          ? 'bg-primary text-primary-foreground'
          : 'shadow-[inset_0_0_0_1.5px_var(--border-strong)]',
      )}
    >
      <Check
        strokeWidth={1.75}
        className={cn(
          'size-4 transition-[opacity,transform] duration-(--dur-fast) ease-(--ease-out-strong)',
          on ? 'scale-100 opacity-100' : 'scale-50 opacity-0',
        )}
      />
    </span>
  );
}

function StepPager({
  at,
  total,
  onMove,
}: {
  at: number;
  total: number;
  onMove: (to: number) => void;
}) {
  const { t } = useI18n();
  return (
    <div className="sticky top-0 flex h-6 flex-none items-center">
      <IconTooltip
        label={t('上一个问题')}
        trigger={
          <Button
            variant="ghost"
            data-testid="chief-question-prev"
            aria-label={t('上一个问题')}
            disabled={at === 0}
            className={ICON_BTN_CLS}
            onClick={() => onMove(at - 1)}
          />
        }
      >
        <ChevronLeft className="size-4" />
      </IconTooltip>
      <span
        data-testid="chief-question-pager"
        className="min-w-7 text-center text-ui text-content-secondary tabular-nums"
      >
        {at + 1}/{total}
      </span>
      <IconTooltip
        label={t('下一个问题')}
        trigger={
          <Button
            variant="ghost"
            data-testid="chief-question-next"
            aria-label={t('下一个问题')}
            disabled={at === total - 1}
            className={ICON_BTN_CLS}
            onClick={() => onMove(at + 1)}
          />
        }
      >
        <ChevronRight className="size-4" />
      </IconTooltip>
    </div>
  );
}

function rowsOf(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>('[data-dock-row]')];
}

function createPreviewUrl(file: File): string | null {
  if (typeof URL.createObjectURL !== 'function') return null;
  return URL.createObjectURL(file);
}

function revokePreviewUrl(url: string | null | undefined): void {
  if (url != null && typeof URL.revokeObjectURL === 'function') {
    URL.revokeObjectURL(url);
  }
}

function splitQuestionImageFiles(
  rawFiles: readonly File[],
  counter: PastedNameCounter,
): { images: File[]; rejected: number } {
  counter.begin(false);
  try {
    const prepared = preparePastedFiles(rawFiles, counter);
    const images: File[] = [];
    let rejected = 0;
    for (const file of prepared) {
      const ext = attachmentExtOf(file.name) || pastedImageExt(file.type) || '';
      if (ext !== '' && isImageAttachmentExt(ext)) images.push(file);
      else rejected += 1;
    }
    return { images, rejected };
  } finally {
    counter.end();
  }
}

export function QuestionCard({
  item,
  pinned = NO_PINNED,
  onAnswer,
  onCancel,
  onAttach,
  draftKey,
  footer,
  enter = false,
}: QuestionCardProps) {
  const { t } = useI18n();
  const approvalRequest = isApprovalRequest(item.requestId);
  const questions = useMemo(
    () =>
      approvalRequest
        ? stripAllRecommendations(item.questions)
        : item.questions.map(recommendedFirst),
    [approvalRequest, item.questions],
  );
  const { drafts, step, commit } = useQuestionDrafts(item, questions, draftKey, pinned);
  const submitting = useSyncExternalStore(
    questionDraftStore.subscribe,
    () => (draftKey === undefined ? false : questionSubmitStore.get(draftKey).submitting),
    () => false,
  );
  const pending = item.status === 'pending' && onAnswer !== undefined && !submitting;
  const lastStep = questions.length - 1;
  const last = step === lastStep;
  const question = questions[step] ?? questions[0];
  const draft = drafts[step];
  const headId = useId();
  const cardRef = useRef<HTMLElement | null>(null);
  const [lockedMinHeight, setLockedMinHeight] = useState<number | null>(null);
  const listRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const draftsRef = useRef(drafts);
  draftsRef.current = drafts;
  const stepRef = useRef(step);
  stepRef.current = step;
  const [pendingByStep, setPendingByStep] = useState<Record<number, PendingAttachment[]>>({});
  const pendingByStepRef = useRef(pendingByStep);
  pendingByStepRef.current = pendingByStep;
  const blobUrlsRef = useRef(new Map<string, string>());
  const cancelledUploadIdsRef = useRef(new Set<string>());
  const nameCounterRef = useRef<PastedNameCounter | null>(null);
  if (nameCounterRef.current === null) nameCounterRef.current = createPastedNameCounter();
  const uploadSeqRef = useRef(0);
  const dragDepthRef = useRef(0);
  const [dragging, setDragging] = useState(false);

  const updatePendingForStep = useCallback(
    (targetStep: number, updater: (prev: PendingAttachment[]) => PendingAttachment[]) => {
      const prevMap = pendingByStepRef.current;
      const current = prevMap[targetStep] ?? [];
      const updated = updater(current);
      const nextMap = { ...prevMap };
      if (updated.length === 0) delete nextMap[targetStep];
      else nextMap[targetStep] = updated;
      pendingByStepRef.current = nextMap;
      setPendingByStep(nextMap);
    },
    [],
  );

  useEffect(() => {
    void item.requestId;
    dragDepthRef.current = 0;
    setDragging(false);
    pendingByStepRef.current = {};
    setPendingByStep({});
    setLockedMinHeight(null);
  }, [item.requestId]);

  useEffect(() => {
    if (!dragging) return;
    const reset = () => {
      dragDepthRef.current = 0;
      setDragging(false);
    };
    window.addEventListener('dragend', reset);
    window.addEventListener('drop', reset);
    return () => {
      window.removeEventListener('dragend', reset);
      window.removeEventListener('drop', reset);
    };
  }, [dragging]);

  useEffect(() => {
    return () => {
      for (const url of blobUrlsRef.current.values()) {
        revokePreviewUrl(url);
      }
      blobUrlsRef.current.clear();
      for (const entries of Object.values(pendingByStepRef.current)) {
        for (const entry of entries) {
          revokePreviewUrl(entry.url);
        }
      }
    };
  }, []);

  const canAttach = !approvalRequest && onAttach !== undefined;
  const stepAttachments = draftAttachmentsOf(draft);
  const stepAttachmentsRef = useRef(stepAttachments);
  stepAttachmentsRef.current = stepAttachments;
  const stepPending = pendingByStep[step] ?? [];
  const stepUploading = stepPending.some((entry) => !entry.failed);
  const anyUploading = Object.values(pendingByStep).some((list) =>
    list.some((entry) => !entry.failed),
  );
  const hasStepAttachments = stepAttachments.length > 0;
  const remainingSlots = Math.max(
    0,
    ASK_USER_ANSWER_MAX_ATTACHMENTS -
      stepAttachments.length -
      stepPending.filter((entry) => !entry.failed).length,
  );

  const getQuestionMedia = useCallback(() => {
    return stepAttachmentsRef.current.flatMap((raw, idx) => {
      const token = parseAttachmentTokens(raw)[0];
      return token !== undefined && mediaKindOf(token) !== null
        ? [{ ...token, scopeId: String(idx) }]
        : [];
    });
  }, []);

  const attachFiles = (rawFiles: readonly File[]) => {
    if (!pending || !canAttach || rawFiles.length === 0) return;
    const counter = nameCounterRef.current ?? createPastedNameCounter();
    nameCounterRef.current = counter;
    const { images, rejected } = splitQuestionImageFiles(rawFiles, counter);
    if (rejected > 0) toast.error(t('仅支持上传图片附件'));
    if (images.length === 0) return;

    const targetStep = stepRef.current;
    const settledCount = draftAttachmentsOf(draftsRef.current[targetStep]).length;
    const activeCount = (pendingByStepRef.current[targetStep] ?? []).filter(
      (entry) => !entry.failed,
    ).length;
    const remaining = Math.max(0, ASK_USER_ANSWER_MAX_ATTACHMENTS - settledCount - activeCount);
    if (images.length > remaining) {
      toast.error(t('单个问题最多附带 {max} 张图片', { max: ASK_USER_ANSWER_MAX_ATTACHMENTS }));
    }
    const accepted = images.slice(0, remaining);
    if (accepted.length === 0) return;

    for (const file of accepted) {
      uploadSeqRef.current += 1;
      const seq = uploadSeqRef.current;
      const uid = `qatt-${seq}`;
      const previewUrl = createPreviewUrl(file);
      const entry: PendingAttachment = {
        uid,
        seq,
        name: file.name,
        mime: file.type,
        size: file.size,
        url: previewUrl,
        failed: false,
      };
      updatePendingForStep(targetStep, (list) => [...list, entry]);

      Promise.resolve(onAttach([file]))
        .then((tokens) => {
          if (cancelledUploadIdsRef.current.has(uid)) {
            cancelledUploadIdsRef.current.delete(uid);
            revokePreviewUrl(previewUrl);
            return;
          }
          const token = tokens[0];
          if (token === undefined || token.trim() === '') {
            const reason = takeAttachmentErrorReason(file) ?? t('上传失败');
            updatePendingForStep(targetStep, (list) =>
              list.map((itemEntry) =>
                itemEntry.uid === uid
                  ? { ...itemEntry, failed: true, errorReason: reason }
                  : itemEntry,
              ),
            );
            return;
          }
          if (previewUrl !== null) blobUrlsRef.current.set(token, previewUrl);
          updatePendingForStep(targetStep, (list) =>
            list.filter((itemEntry) => itemEntry.uid !== uid),
          );
          const currentDraft = draftsRef.current[targetStep];
          if (currentDraft === undefined) return;
          const nextDraft = withDraftAttachments(currentDraft, [
            ...draftAttachmentsOf(currentDraft),
            token,
          ]);
          const nextDrafts = replaceQuestionDraft(draftsRef.current, targetStep, nextDraft);
          draftsRef.current = nextDrafts;
          commit(nextDrafts, stepRef.current);
        })
        .catch((err) => {
          if (cancelledUploadIdsRef.current.has(uid)) {
            cancelledUploadIdsRef.current.delete(uid);
            revokePreviewUrl(previewUrl);
            return;
          }
          const reason =
            takeAttachmentErrorReason(file) ??
            (err instanceof Error && err.message.trim() !== '' ? err.message : t('上传失败'));
          updatePendingForStep(targetStep, (list) =>
            list.map((itemEntry) =>
              itemEntry.uid === uid
                ? { ...itemEntry, failed: true, errorReason: reason }
                : itemEntry,
            ),
          );
        });
    }
  };

  const removeSettledAttachment = (targetStep: number, index: number) => {
    const currentDraft = draftsRef.current[targetStep];
    if (currentDraft === undefined) return;
    const current = draftAttachmentsOf(currentDraft);
    const removed = current[index];
    const next = current.filter((_, idx) => idx !== index);
    pinned.find((pin) => pin.token === removed)?.remove();
    if (removed !== undefined && !next.includes(removed)) {
      const url = blobUrlsRef.current.get(removed);
      if (url !== undefined) {
        revokePreviewUrl(url);
        blobUrlsRef.current.delete(removed);
      }
    }
    const nextDrafts = replaceQuestionDraft(
      draftsRef.current,
      targetStep,
      withDraftAttachments(currentDraft, next),
    );
    draftsRef.current = nextDrafts;
    commit(nextDrafts, stepRef.current);
  };

  const removePendingAttachment = (targetStep: number, uid: string) => {
    cancelledUploadIdsRef.current.add(uid);
    const removed = (pendingByStepRef.current[targetStep] ?? []).find((entry) => entry.uid === uid);
    revokePreviewUrl(removed?.url);
    updatePendingForStep(targetStep, (list) => list.filter((entry) => entry.uid !== uid));
  };

  const onFileInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(event.target.files ?? []);
    event.target.value = '';
    if (files.length > 0) attachFiles(files);
  };

  const onCardPaste = (event: ClipboardEvent<HTMLElement>) => {
    if (!pending || !canAttach) return;
    const files = filesFromClipboardData(event.clipboardData);
    if (files.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    attachFiles(files);
  };

  const onCardDragEnter = (event: DragEvent<HTMLElement>) => {
    if (!pending || !canAttach || !carriesFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    dragDepthRef.current += 1;
    setDragging(true);
  };

  const onCardDragOver = (event: DragEvent<HTMLElement>) => {
    if (!pending || !canAttach || !carriesFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    event.dataTransfer.dropEffect = 'copy';
  };

  const onCardDragLeave = (event: DragEvent<HTMLElement>) => {
    if (!pending || !canAttach) return;
    if (dragDepthRef.current === 0 && !carriesFiles(event.dataTransfer)) return;
    event.stopPropagation();
    dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
    if (dragDepthRef.current === 0) setDragging(false);
  };

  const onCardDrop = (event: DragEvent<HTMLElement>) => {
    if (!pending || !canAttach || !carriesFiles(event.dataTransfer)) return;
    event.preventDefault();
    event.stopPropagation();
    dragDepthRef.current = 0;
    setDragging(false);
    const files = Array.from(event.dataTransfer.files);
    if (files.length > 0) attachFiles(files);
  };

  const stepComplete = questionDraftComplete(drafts[step], question);
  const completeIn = (source: QuestionDraft[]) =>
    pending && questions.every((q, i) => questionDraftComplete(source[i], q));
  const allComplete = completeIn(drafts);
  const firstOpen = (source: QuestionDraft[]) =>
    questions.findIndex((q, i) => !questionDraftComplete(source[i], q));

  const submitWith = (source: QuestionDraft[]) => {
    if (draftKey !== undefined && questionSubmitStore.get(draftKey).submitting) return;
    if (
      Object.values(pendingByStepRef.current).some((list) => list.some((entry) => !entry.failed))
    ) {
      return;
    }
    if (!completeIn(source)) {
      const open = firstOpen(source);
      if (open >= 0) commitStep(source, open);
      return;
    }
    onAnswer?.({
      requestId: item.requestId,
      answers: source.map((d, i) => {
        const header = questions[i]?.header ?? '';
        const attachments = draftAttachmentsOf(d);
        const att = attachments.length > 0 ? { attachments } : {};
        if (d.kind === 'text') {
          const text = d.value.trim();
          return { header, ...(text !== '' ? { text } : {}), ...att };
        }
        const choices = [...d.picked];
        if (d.other && d.otherText.trim() !== '') choices.push(d.otherText.trim());
        return { header, ...(choices.length > 0 ? { choices } : {}), ...att };
      }),
    });
  };

  const lockCardHeight = useCallback(() => {
    if (questions.length <= 1 || cardRef.current === null) return;
    const measured = Math.ceil(cardRef.current.getBoundingClientRect().height);
    if (measured <= 0) return;
    const maxCap = Math.floor(Math.min(window.innerHeight * 0.6, 560));
    const clamped = Math.min(measured, maxCap);
    if (clamped <= 0) return;
    setLockedMinHeight((prev) => (prev !== null && prev >= clamped ? prev : clamped));
  }, [questions.length]);
  useLayoutEffect(() => {
    if (questions.length <= 1) return;
    lockCardHeight();
  }, [item.requestId, step, questions.length, lockCardHeight]);
  const commitStep = (nextDrafts: QuestionDraft[], nextStep: number) => {
    if (nextStep !== step) lockCardHeight();
    commit(nextDrafts, nextStep);
  };
  const canAdvance = pending && stepComplete && !stepUploading && !(last && anyUploading);
  const advance = () => {
    if (!canAdvance) return;
    if (last) {
      submitWith(drafts);
      return;
    }
    commitStep(drafts, Math.min(lastStep, step + 1));
  };
  const advanceRef = useRef(advance);
  advanceRef.current = advance;

  const choose = (optionIndex: number) => {
    if (question === undefined || !pending) return;
    const picked = applyQuestionPick(drafts, step, question, optionIndex);
    if (question.multiSelect === true) {
      commit(picked, step);
      return;
    }
    if (!last) {
      commitStep(picked, step + 1);
      return;
    }
    commit(picked, step);
    if (!anyUploading) submitWith(picked);
  };

  const otherText =
    draft === undefined ? '' : draft.kind === 'text' ? draft.value : draft.otherText;
  const setOther = (text: string) => {
    if (draft === undefined || question === undefined) return;
    const attachments = draftAttachmentsOf(draft);
    const next =
      draft.kind === 'text'
        ? withDraftAttachments({ kind: 'text', value: text }, attachments)
        : withDraftAttachments(
            {
              kind: 'choices',
              picked: question.multiSelect === true ? draft.picked : [],
              other: text.trim() !== '',
              otherText: text,
            },
            attachments,
          );
    commit(replaceQuestionDraft(drafts, step, next), step);
  };

  const skip = () => {
    if (!pending || onCancel === undefined) return;
    questionState.dismissWithUndo(item.requestId, { title: t('已跳过提问'), undo: t('撤销') }, () =>
      onCancel(item.requestId),
    );
  };

  if (question === undefined || item.status !== 'pending') return null;

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (isImeComposing(event)) return;
    if (event.key === 'Enter' && (event.ctrlKey || event.metaKey)) {
      if (approvalRequest) return;
      event.preventDefault();
      advanceRef.current();
      return;
    }
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    const root = listRef.current;
    if (root === null) return;
    const rows = rowsOf(root);
    const target = event.target as HTMLElement;
    const at = rows.indexOf(target);
    const typing = target instanceof HTMLInputElement;
    if (!typing && /^[1-9]$/.test(event.key)) {
      const row = rows[Number(event.key) - 1];
      if (row === undefined) return;
      event.preventDefault();
      row.focus();
      return;
    }
    if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && at >= 0) {
      event.preventDefault();
      rows[(at + (event.key === 'ArrowDown' ? 1 : rows.length - 1)) % rows.length]?.focus();
    }
  };

  const approval = approvalRequest ? approvalCardOf(question, t) : null;
  if (approval !== null) {
    const submittedIndex =
      submitting && draft?.kind === 'choices'
        ? question.options.findIndex(
            (option) => (option.decision ?? option.label) === draft.picked[0],
          )
        : -1;
    return (
      <section
        data-testid="chief-question"
        data-request-id={item.requestId}
        aria-label={t('待回答的提问')}
        onKeyDown={onKeyDown}
        className="flex w-full min-w-0 flex-col items-stretch gap-1"
      >
        <ApprovalCard
          card={approval}
          disabled={!pending}
          busy={submittedIndex < 0 ? null : `chief-question-option-${step}-${submittedIndex}`}
          actions={question.options.map((option, oi) => ({
            label: approvalChoiceLabel(option.label, t),
            testId: `chief-question-option-${step}-${oi}`,
            onClick: () => choose(oi),
          }))}
        />
        {footer}
      </section>
    );
  }

  const multi = question.multiSelect === true;
  const typed = otherText.trim() !== '';
  const picked = draft?.kind === 'choices' ? draft.picked : [];
  const count = picked.length + (typed ? 1 : 0);
  const disabled = !pending;
  const submitLabel = last ? (allComplete ? t('提交回答') : t('跳到未回答的问题')) : t('下一步');
  const go = (testId: string, enabled: boolean) => (
    <IconTooltip
      label={submitLabel}
      trigger={
        <Button
          variant="primary"
          size="icon-sm"
          data-testid={testId}
          aria-label={submitLabel}
          aria-busy={submitting || undefined}
          disabled={!enabled}
          className={GO_CLS}
          onClick={advance}
        />
      }
    >
      {submitting ? <RingSpinner className="size-4" /> : <ArrowUp className="size-4" />}
    </IconTooltip>
  );
  const skipButton = onCancel !== undefined && (
    <Button
      variant="secondary"
      size="sm"
      data-testid="chief-question-skip"
      disabled={!pending}
      className={SKIP_CLS}
      onClick={skip}
    >
      {t('跳过')}
    </Button>
  );
  const freeText = question.options.length === 0;

  return (
    <section
      ref={cardRef}
      data-testid="chief-question"
      data-request-id={item.requestId}
      data-multi={multi ? '' : undefined}
      data-drop-target={dragging ? 'true' : undefined}
      aria-label={t('待回答的提问')}
      style={lockedMinHeight !== null ? { minHeight: `${lockedMinHeight}px` } : undefined}
      onKeyDown={onKeyDown}
      onPaste={canAttach ? onCardPaste : undefined}
      onDragEnter={canAttach ? onCardDragEnter : undefined}
      onDragOver={canAttach ? onCardDragOver : undefined}
      onDragLeave={canAttach ? onCardDragLeave : undefined}
      onDrop={canAttach ? onCardDrop : undefined}
      className={cn(
        CARD_CLS,
        enter && 'dock-enter',
        dragging && 'ring-2 ring-(--focus-ring) border-(--focus-ring)',
      )}
    >
      {questions.length > 1 && (
        <div
          data-testid="chief-question-steps"
          className="flex flex-none flex-wrap items-center justify-between gap-2 border-b border-border-subtle px-3 py-2"
        >
          <div className="flex min-w-0 flex-wrap items-center gap-1">
            {questions.map((prompt, index) => {
              const done = questionDraftComplete(drafts[index], prompt);
              const title = prompt.header.trim();
              return (
                <Button
                  key={index}
                  type="button"
                  variant="ghost"
                  size="xs"
                  data-testid={`chief-question-step-${index}`}
                  aria-current={index === step ? 'step' : undefined}
                  className={cn(
                    'h-6 max-w-44 gap-1 rounded-(--radius-tile) px-2 font-medium text-content-secondary',
                    index === step && 'bg-(--menu-hover) text-foreground',
                  )}
                  onClick={() => commitStep(drafts, index)}
                >
                  {done ? (
                    <Check
                      aria-hidden
                      strokeWidth={2}
                      className="size-3.5 flex-none text-running"
                    />
                  ) : (
                    <span className="flex-none tabular-nums">{index + 1}</span>
                  )}
                  <span className="min-w-0 truncate">
                    {title !== '' ? title : t('问题 {n}', { n: index + 1 })}
                  </span>
                </Button>
              );
            })}
          </div>
          <StepPager at={step} total={questions.length} onMove={(to) => commitStep(drafts, to)} />
        </div>
      )}
      <div className="flex min-h-0 flex-[0_1_auto] items-start gap-2 overflow-y-auto overscroll-contain px-4 pt-3 pb-1 [scrollbar-width:thin]">
        <div
          id={headId}
          data-testid="chief-question-text"
          title={question.header === '' ? undefined : question.header}
          className="min-w-0 flex-1 font-sans text-body text-pretty text-foreground wrap-anywhere [&_p]:m-0"
        >
          <ChatMarkdown text={question.question} inlineOnly />
        </div>
      </div>
      <div
        ref={listRef}
        data-slot="question-list"
        className="mb-2 min-h-0 flex-[0_1_auto] overflow-y-auto overscroll-contain [scrollbar-width:thin]"
      >
        <fieldset aria-labelledby={headId} className="m-0 min-w-0 border-0 px-2 pt-1 pb-1">
          {question.options.map((option, oi) => {
            const description =
              option.description !== undefined && option.description !== ''
                ? option.description
                : null;
            const label = (
              <OptionLabel
                label={option.label}
                description={description}
                recommended={oi === 0 && option.recommended === true}
              />
            );
            const on = picked.includes(option.label);
            return multi ? (
              <Button
                key={oi}
                type="button"
                aria-pressed={on}
                data-dock-row=""
                data-testid={`chief-question-option-${step}-${oi}`}
                disabled={disabled}
                variant="ghost"
                className={cn(ROW_CLS, ROW_BUTTON_CLS)}
                onClick={() => choose(oi)}
              >
                <CheckBox on={on} />
                {label}
              </Button>
            ) : (
              <Button
                key={oi}
                type="button"
                data-dock-row=""
                data-testid={`chief-question-option-${step}-${oi}`}
                aria-pressed={on}
                disabled={disabled}
                variant="ghost"
                className={cn(ROW_CLS, ROW_BUTTON_CLS)}
                onClick={() => choose(oi)}
              >
                <span aria-hidden className={KEY_CLS}>
                  {oi + 1}
                </span>
                {label}
              </Button>
            );
          })}
          <div
            data-slot="question-other-row"
            className={cn(
              ROW_CLS,
              'grid-cols-[24px_minmax(0,1fr)_auto] focus-within:bg-(--menu-hover)',
            )}
          >
            {multi ? (
              <CheckBox on={typed} />
            ) : (
              <span aria-hidden className={KEY_CLS}>
                <Pencil className="size-4" strokeWidth={1.75} />
              </span>
            )}
            <Input
              data-dock-row=""
              data-testid={`chief-question-other-${step}`}
              type="text"
              autoComplete="off"
              value={otherText}
              disabled={disabled}
              placeholder={freeText ? t('输入你的回答') : t('输入你自己的回答…')}
              aria-label={freeText ? t('输入你的回答') : t('输入你自己的回答…')}
              className={OTHER_INPUT_CLS}
              onChange={(event) => setOther(event.target.value)}
              onFocus={(event) =>
                event.currentTarget.parentElement?.scrollIntoView({ block: 'nearest' })
              }
              onKeyDown={(event) => {
                if (isImeComposing(event) || event.key !== 'Enter') return;
                if (event.ctrlKey || event.metaKey) return;
                event.preventDefault();
                advance();
              }}
            />
            <div className="flex flex-none items-center gap-1">
              {canAttach && (
                <>
                  <input
                    ref={fileInputRef}
                    data-testid="chief-question-file-input"
                    type="file"
                    accept={IMAGE_ATTACHMENT_ACCEPT}
                    multiple
                    tabIndex={-1}
                    className="hidden"
                    onChange={onFileInputChange}
                  />
                  <IconTooltip
                    label={t('添加图片')}
                    trigger={
                      <Button
                        type="button"
                        variant="ghost"
                        size="icon-xs"
                        data-testid="chief-question-attach"
                        aria-label={t('添加图片')}
                        disabled={disabled || remainingSlots <= 0}
                        className={ICON_BTN_CLS}
                        onClick={() => fileInputRef.current?.click()}
                      />
                    }
                  >
                    <ImagePlus className="size-4" strokeWidth={1.75} />
                  </IconTooltip>
                </>
              )}
              {!multi &&
                (typed || hasStepAttachments || stepUploading
                  ? go('chief-question-submit', canAdvance)
                  : skipButton)}
            </div>
          </div>
        </fieldset>
      </div>
      {(stepAttachments.length > 0 || stepPending.length > 0) && (
        <div
          data-testid="chief-question-attachments"
          role="status"
          aria-label={t('图片附件')}
          className="flex flex-none flex-wrap items-center gap-2 px-4 pt-1 pb-2.5"
        >
          <MediaGalleryScope mode="replace" getItems={getQuestionMedia}>
            {stepAttachments.map((raw, idx) => {
              const token = parseAttachmentTokens(raw)[0];
              if (token === undefined) return null;
              const previewSrc = blobUrlsRef.current.get(raw);
              return (
                <MediaItemScope key={`${raw}#${idx}`} scopeId={String(idx)}>
                  <FileTile
                    compact
                    file={token}
                    {...(previewSrc !== undefined ? { previewSrc } : {})}
                    {...(pending ? { onRemove: () => removeSettledAttachment(step, idx) } : {})}
                  />
                </MediaItemScope>
              );
            })}
            {stepPending.map((entry) => (
              <ComposerAttachmentTile
                key={entry.uid}
                compact
                testId="attachment-pending"
                name={entry.name}
                state={entry.failed ? 'error' : 'uploading'}
                {...(entry.errorReason !== undefined ? { errorReason: entry.errorReason } : {})}
                {...(entry.url !== null ? { imageSrc: entry.url } : {})}
                {...(pending ? { onRemove: () => removePendingAttachment(step, entry.uid) } : {})}
              />
            ))}
          </MediaGalleryScope>
        </div>
      )}
      {multi && (
        <div className="flex min-h-11 flex-none items-center gap-2 py-2 pr-3 pl-4">
          <span
            data-testid="chief-question-count"
            className="mr-auto text-ui text-content-secondary tabular-nums"
          >
            {stepAttachments.length === 0
              ? t('已选 {n} 个', { n: count })
              : count > 0
                ? t('已选 {n} 项 · {m} 张图', { n: count, m: stepAttachments.length })
                : t('已附 {m} 张图', { m: stepAttachments.length })}
          </span>
          {skipButton}
          {go('chief-question-submit', canAdvance)}
        </div>
      )}
      {footer}
    </section>
  );
}
