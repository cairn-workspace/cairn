import type { MemoryEditRecord } from '@cairn/shared';
import { useQueryClient } from '@tanstack/react-query';
import { cn } from 'cn';
import { diffLines } from 'diff';
import { ArrowUp, Square } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useConnected } from '../api/connection-state.js';
import { useApiMutations, useCurrentMemoryEdit } from '../api/hooks.js';
import { CHAT_BODY_CLS } from '../components/chat/chat-body.js';
import { formatClock } from '../components/chat/live-row.js';
import { IconTooltip } from '../components/icon-tooltip.js';
import { Button } from '../components/ui/button.js';
import { Textarea } from '../components/ui/textarea.js';
import { toastError } from '../components/ui/toaster.js';
import { useIntervalNow } from '../hooks/use-interval-now.js';
import { useI18n } from '../i18n/provider.js';
import type { TFunc } from '../i18n/translate.js';
import { isImeComposing } from '../lib/ime.js';
import {
  ComposerGlass,
  SEND_BTN_CLS,
  SEND_ICON_CLS,
  SEND_OFF_CLS,
  STOP_BTN_CLS,
} from './composer-surface.js';

type DiffLine = { sign: '-' | '+' | ' '; text: string } | { sign: 'gap' };

export function changedLines(before: string, after: string, context = 1): DiffLine[] {
  if (before === after) return [];
  const all: { sign: '-' | '+' | ' '; text: string }[] = [];
  for (const part of diffLines(before, after)) {
    const sign = part.added ? '+' : part.removed ? '-' : ' ';
    for (const text of part.value.replace(/\n$/, '').split('\n')) all.push({ sign, text });
  }
  const keep = all.map(() => false);
  all.forEach((line, index) => {
    if (line.sign === ' ') return;
    for (let k = Math.max(0, index - context); k <= Math.min(all.length - 1, index + context); k++)
      keep[k] = true;
  });
  const out: DiffLine[] = [];
  all.forEach((line, index) => {
    if (keep[index]) out.push(line);
    else if (out.length > 0 && out.at(-1)?.sign !== 'gap' && keep.slice(index).includes(true))
      out.push({ sign: 'gap' });
  });
  return out;
}

export function MemoryChangeDiff({ before, after }: { before: string; after: string }) {
  const lines = changedLines(before, after);
  if (lines.length === 0) return null;
  return (
    <div
      data-slot="memory-edit-diff"
      className="mt-2 font-mono text-ui leading-5 whitespace-pre-wrap break-words"
    >
      {lines.map((line, index) =>
        line.sign === 'gap' ? (
          <div key={`${index}-gap`} className="px-1 text-content-secondary">
            ⋯
          </div>
        ) : (
          <div
            key={`${index}-${line.sign}`}
            className={cn(
              'px-1',
              line.sign === '+' && 'bg-(--diff-add-bg) shadow-[inset_2px_0_0_var(--diff-add-fg)]',
              line.sign === '-' && 'bg-(--diff-del-bg) shadow-[inset_2px_0_0_var(--destructive)]',
              line.sign === ' ' && 'text-content-secondary',
            )}
          >
            {line.sign === ' ' ? '  ' : `${line.sign} `}
            {line.text}
          </div>
        ),
      )}
    </div>
  );
}

function statusLine(edit: MemoryEditRecord, elapsed: number | null, t: TFunc): string {
  const changes = edit.receipts.length;
  switch (edit.status) {
    case 'working':
      return t('Coordinator 正在改记忆{elapsed}', {
        elapsed: elapsed === null ? '' : ` · ${formatClock(elapsed)}`,
      });
    case 'done':
      return changes === 0
        ? t('Coordinator 看过了，记忆没有要改的。')
        : t('已按你的话改了 {count} 处', { count: changes });
    case 'awaiting_input':
      return edit.reply ?? t('Coordinator 需要确认后再修改。');
    case 'partial':
      return t('已修改 {count} 处，其余未完成', { count: changes });
    case 'stopped':
      return t('已停止，记忆没有变');
    case 'failed':
      return t('Coordinator 本次未能修改，记忆未改变。');
  }
}

export function memoryEditTouchedFiles(edit: MemoryEditRecord | null | undefined): Set<string> {
  const keys = new Set<string>();
  if (edit === null || edit === undefined) return keys;
  if (edit.status !== 'done' && edit.status !== 'partial') return keys;
  for (const receipt of edit.receipts) {
    keys.add(`${receipt.scope ?? 'team'}:${receipt.file ?? 'MEMORY.md'}`);
  }
  return keys;
}

export function MemoryEditComposer({
  teamId,
  projectId = null,
  file = null,
  embedded = false,
  onShowChanges,
}: {
  teamId: string | undefined;
  projectId?: string | null;
  file?: string | null;
  embedded?: boolean;
  onShowChanges?: (edit: MemoryEditRecord) => void;
}) {
  const { t } = useI18n();
  const connected = useConnected();
  const qc = useQueryClient();
  const editQ = useCurrentMemoryEdit(teamId, teamId !== undefined);
  const mutations = useApiMutations(teamId);
  const scopeKey = `${projectId ?? 'team'}:${file ?? ''}`;
  const rawEdit = editQ.data ?? null;
  const matchesScope =
    rawEdit !== null &&
    (rawEdit.projectId ?? null) === projectId &&
    (file === null || rawEdit.file === null || rawEdit.file === file);
  const edit = matchesScope ? rawEdit : null;
  const otherScopeWorking = rawEdit !== null && !matchesScope && rawEdit.status === 'working';
  const [draftsByScope, setDraftsByScope] = useState<Record<string, string>>({});
  const draft = draftsByScope[scopeKey] ?? '';
  const setDraft = (next: string | ((current: string) => string)) => {
    setDraftsByScope((current) => {
      const prev = current[scopeKey] ?? '';
      const value = typeof next === 'function' ? next(prev) : next;
      return value === prev ? current : { ...current, [scopeKey]: value };
    });
  };
  const restoredFor = useRef<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const [wrappedLines, setWrappedLines] = useState(false);
  const working = edit?.status === 'working';
  const now = useIntervalNow(working);
  const elapsed =
    working && edit !== null ? Math.max(0, Math.floor((now - edit.updatedAt) / 1000)) : null;

  useEffect(() => {
    const node = textareaRef.current;
    if (node === null || typeof ResizeObserver === 'undefined') {
      setWrappedLines(false);
      return;
    }
    const syncWrapped = () => setWrappedLines(node.offsetHeight > 36);
    syncWrapped();
    const observer = new ResizeObserver(syncWrapped);
    observer.observe(node);
    return () => observer.disconnect();
  }, []);

  const receiptCount = edit?.receipts.length ?? 0;
  const editStatus = edit?.status ?? null;
  useEffect(() => {
    if (receiptCount > 0 || editStatus === 'done') {
      void qc.invalidateQueries({ queryKey: ['memories', teamId] });
    }
  }, [qc, teamId, receiptCount, editStatus]);

  useEffect(() => {
    if (edit !== null && edit.status === 'failed' && restoredFor.current !== edit.id) {
      restoredFor.current = edit.id;
      setDraft((current) => (current === '' ? edit.instruction : current));
    }
  }, [edit, scopeKey]);

  const continuable =
    edit !== null && (edit.status === 'awaiting_input' || edit.status === 'partial');
  const sending = mutations.submitMemoryEdit.isPending;
  const stopping = mutations.stopMemoryEdit.isPending;
  const canSend = connected && !sending && !otherScopeWorking && draft.trim() !== '';
  const line = edit !== null ? statusLine(edit, elapsed, t) : null;
  const hasBanner =
    (edit !== null && line !== null) ||
    !connected ||
    otherScopeWorking ||
    mutations.submitMemoryEdit.isError;
  const expandedShape = (wrappedLines && draft !== '') || draft.includes('\n') || hasBanner;

  const send = () => {
    const text = draft.trim();
    if (!canSend) return;
    mutations.submitMemoryEdit.mutate(
      continuable && edit !== null
        ? { text, editId: edit.id, attempt: edit.attempt }
        : {
            text,
            ...(file !== null ? { file } : {}),
            ...(projectId !== null ? { projectId } : {}),
          },
      {
        onSuccess: () => setDraft(''),
        onError: () => setDraft((current) => (current === '' ? text : current)),
      },
    );
  };
  const stop = () => {
    if (edit === null || stopping) return;
    mutations.stopMemoryEdit.mutate(
      { editId: edit.id, attempt: edit.attempt },
      { onError: (error) => toastError(t('停止失败，请重试。'), error) },
    );
  };

  return (
    <div
      data-testid="memory-edit-composer"
      className={cn(
        embedded
          ? 'w-full'
          : 'sticky bottom-0 -mx-3 mt-auto bg-dialog-surface px-3 pt-3 pb-4 before:pointer-events-none before:absolute before:inset-x-0 before:bottom-full before:h-5 before:bg-gradient-to-t before:from-dialog-surface before:to-transparent',
        'z-1',
      )}
    >
      <ComposerGlass
        dataSlot="memory-edit-composer"
        expanded={expandedShape}
        onPointerDown={(event) => {
          if (!connected || sending || event.button !== 0) return;
          const target = event.target;
          if (!(target instanceof Element)) return;
          const onShellPadding =
            target === event.currentTarget ||
            target.getAttribute('data-slot') === 'composer-glass-body';
          const onInputRowSpace =
            target.closest('[data-slot="composer-input-row"]') !== null &&
            target.closest(
              'button, a, input, textarea, [role="button"], [role="combobox"], [role="listbox"], [role="menu"], [data-compose-target]',
            ) === null;
          if (!onShellPadding && !onInputRowSpace) return;
          if (event.pointerType === 'mouse') event.preventDefault();
          textareaRef.current?.focus({ preventScroll: true });
        }}
        className="px-3.5 py-2.25"
      >
        {edit !== null && line !== null && (
          <div
            data-testid="memory-edit-status"
            className="mb-1.5 flex min-w-0 items-baseline gap-3 border-b border-border pb-2"
          >
            <p
              className={cn(
                'min-w-0 flex-1 text-ui',
                edit.status === 'awaiting_input'
                  ? 'break-words text-(--accent-text)'
                  : 'truncate text-content-secondary',
              )}
              title={edit.instruction}
              role={edit.status === 'failed' ? 'alert' : undefined}
            >
              {line}
            </p>
            {onShowChanges !== undefined && edit.receipts.length > 0 && !working && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                data-testid="memory-edit-show-changes"
                className="h-auto flex-none p-0 text-ui font-normal text-foreground underline underline-offset-4 hover:bg-transparent"
                onClick={() => onShowChanges(edit)}
              >
                {t('看改动')}
              </Button>
            )}
          </div>
        )}
        {!connected && (
          <p className="mb-1.5 text-ui text-content-secondary">
            {t('离线中。重新连接后才能让 Coordinator 修改。')}
          </p>
        )}
        {connected && otherScopeWorking && (
          <p className="mb-1.5 text-ui text-content-secondary">
            {t('其他范围有一条记忆修改正在进行。')}
          </p>
        )}
        <div data-slot="composer-input-row" className="flex items-end gap-2">
          <div className="relative min-w-0 flex-1">
            <Textarea
              ref={textareaRef}
              rows={1}
              data-testid="memory-edit-input"
              data-compose-target=""
              className={`max-h-30 min-h-7 resize-none overflow-y-auto rounded-none border-none bg-transparent px-0.5 py-0.75 font-sans ${CHAT_BODY_CLS} md:text-ui tabular-nums shadow-none placeholder:text-(--text-secondary) focus-visible:border-transparent focus-visible:ring-0 focus-visible:outline-none dark:bg-transparent`}
              readOnly={!connected || sending}
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              onKeyDown={(event) => {
                if (isImeComposing(event)) return;
                if (event.key === 'Enter' && !event.shiftKey) {
                  event.preventDefault();
                  send();
                }
              }}
              placeholder={t('告诉 Coordinator 要记住或改什么')}
              aria-label={t('告诉 Coordinator 要记住或改什么')}
            />
          </div>
          {working ? (
            <IconTooltip
              label={t('停止')}
              trigger={
                <Button
                  variant="ghost"
                  size="icon"
                  data-testid="memory-edit-stop"
                  disabled={stopping}
                  className={cn(STOP_BTN_CLS, 'ml-auto pointer-coarse:size-11')}
                  onClick={stop}
                />
              }
            >
              <Square className="size-3 fill-current" />
            </IconTooltip>
          ) : (
            <IconTooltip
              label={t('发送')}
              trigger={
                <Button
                  variant={canSend ? 'primary' : 'ghost'}
                  size="icon"
                  data-testid="memory-edit-send"
                  disabled={!canSend}
                  className={cn(SEND_BTN_CLS, 'pointer-coarse:size-11', !canSend && SEND_OFF_CLS)}
                  onClick={send}
                />
              }
            >
              <ArrowUp className={SEND_ICON_CLS} />
            </IconTooltip>
          )}
        </div>
        {mutations.submitMemoryEdit.isError && (
          <p role="alert" className="mt-1.5 text-ui text-destructive">
            {t('未能发送，内容仍在输入框里，请重试。')}
          </p>
        )}
      </ComposerGlass>
    </div>
  );
}
