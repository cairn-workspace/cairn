import { ATTACHMENT_ACCEPT } from '@cairn/shared';
import { cn } from 'cn';
import { ArrowUp, Paperclip, Plus, Square } from 'lucide-react';
import {
  memo,
  type ReactNode,
  type Ref,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from 'react';
import { fetchChiefContextBreakdown } from '../api/compaction.js';
import { type ModelControl, useThreadModelControl } from '../api/conversation-model.js';
import { useChief, useComposerHistory, useMachines } from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { coordinatorCanAnswer } from '../board/first-run-checklist-model.js';
import { useNarrow } from '../board/use-narrow.js';
import { CHAT_BODY_CLS } from '../components/chat/chat-body.js';
import { IconTooltip } from '../components/icon-tooltip.js';
import { KeyedMenuContent, KeyedMenuItem } from '../components/menu-keys.js';
import { HOME_COMPOSER_CLS } from '../components/sheet.js';
import { Button } from '../components/ui/button.js';
import {
  DropdownMenu,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../components/ui/dropdown-menu.js';
import { Tooltip, TooltipContent, TooltipTrigger } from '../components/ui/tooltip.js';
import { useI18n } from '../i18n/provider.js';
import { isImeComposing } from '../lib/ime.js';
import { useVoiceInput } from '../lib/voice-input.js';
import type { OarContextBreakdown } from '../oar/api.js';
import { ComposerAttachments } from '../overlay/composer-attachments.js';
import { useComposerWire } from '../overlay/composer-wire.js';
import { MENTION_EDITOR_CLS, MentionHighlight } from '../overlay/mention-highlight.js';
import { MentionInline } from '../overlay/mention-inline.js';
import type { MentionGroups } from '../overlay/mention-token.js';
import { PlainEditor } from '../overlay/plain-editor.js';
import type { ChiefContextUsage, ComposerFileSeed } from '../types/records.js';
import type { ComposerBinding } from './composer-binding.js';
import { useComposerModel } from './composer-model-chip.js';
import { ContextMeterLine, ContextMeterRing, contextPercentOf } from './context-meter-ring.js';
import { usePillHoverGlide } from './use-pill-hover-glide.js';
import { VoiceFallbackNotice, VoiceMicButton, VoiceStatusStrip } from './voice-input-controls.js';

export const TOOL_BTN_CLS =
  "size-7 cursor-pointer rounded-(--radius-control) text-(--text-secondary) hover:bg-(--menu-hover) hover:text-foreground dark:hover:bg-(--menu-hover) dark:hover:text-foreground [&_svg:not([class*='size-'])]:size-auto";

// Send is a 28px plate (plan D4): a quiet glyph while there is nothing to send, the accent once there is (plan D1).
// The fill comes from the Button variant (ghost or primary) so the shared press rules paint hover and press.
export const SEND_BTN_CLS =
  'ml-auto size-7 flex-none cursor-pointer rounded-full border-0 p-0 aria-expanded:bg-transparent';
export const SEND_OFF_CLS =
  'bg-tonal text-content-secondary hover:bg-(--menu-hover) hover:text-content-secondary';
export const STOP_BTN_CLS =
  'size-7 flex-none cursor-pointer rounded-full border-0 bg-foreground p-0 text-background hover:bg-foreground/85 dark:hover:bg-foreground/85';
export const SEND_ICON_CLS = 'size-4.5';
export const ROUND_HIT_CLS =
  'group/round -mx-1.5 -mt-1 -mb-2 size-11 flex-none cursor-pointer rounded-full border-0 bg-transparent p-0 text-foreground hover:bg-transparent dark:hover:bg-transparent aria-expanded:bg-transparent';
export const ROUND_FACE_CLS = 'grid size-8 place-items-center rounded-full';
export const MENU_CONTENT_CLS = 'w-auto max-w-80 min-w-56';
export const COMPOSER_FIELD_CLS = 'shadow-(--e1)';

export function ComposerGlass({
  dataSlot = 'composer-glass',
  expanded = false,
  dropActive = false,
  className,
  onPointerDown,
  children,
}: {
  dataSlot?: string;
  expanded?: boolean;
  dropActive?: boolean;
  className?: string;
  onPointerDown?: React.PointerEventHandler<HTMLDivElement>;
  children: ReactNode;
}) {
  const specularRef = useRef<HTMLSpanElement | null>(null);
  return (
    <div
      data-slot={dataSlot}
      data-expanded={expanded ? 'true' : undefined}
      data-drop-target={dropActive ? '' : undefined}
      onPointerMove={(event) => {
        if (event.pointerType === 'touch') return;
        const spec = specularRef.current;
        if (spec === null) return;
        const rect = event.currentTarget.getBoundingClientRect();
        if (rect.width <= 0 || rect.height <= 0) return;
        const mx = ((event.clientX - rect.left) / rect.width) * 100;
        const my = ((event.clientY - rect.top) / rect.height) * 100;
        spec.style.setProperty('--glass-mx', `${mx.toFixed(1)}%`);
        spec.style.setProperty('--glass-my', `${my.toFixed(1)}%`);
      }}
      onPointerDown={onPointerDown}
      className={cn(
        '@container/composer relative z-1 border-0 bg-transparent shadow-(--composer-glass-edge) data-drop-target:ring-2 data-drop-target:ring-(--focus-ring)',
        expanded ? 'rounded-(--radius-window)' : 'rounded-full',
        className,
      )}
    >
      <span aria-hidden="true" data-slot="composer-glass-rim" />
      <span aria-hidden="true" data-slot="composer-glass-core" />
      <span aria-hidden="true" ref={specularRef} data-slot="composer-glass-specular" />
      <div data-slot="composer-glass-body" className="relative z-1">
        {children}
      </div>
    </div>
  );
}

export function composerPlusVisible(input: {
  editable: boolean;
  hasAttachment: boolean;
  narrow: boolean;
  hasModelRow: boolean;
  showMeter?: boolean | undefined;
  noModel?: boolean;
}): boolean {
  const canAttach = input.editable && input.hasAttachment && input.noModel !== true;
  return canAttach || (input.narrow && (input.hasModelRow || input.showMeter === true));
}

/** What the composer's model and context controls show about the conversation it talks to. */
export interface ComposerFacts {
  model: ModelControl | null;
  context: ChiefContextUsage | null;
  loading: boolean;
}

export interface ComposerSurfaceHandle {
  focus: (options?: FocusOptions) => void;
  attach: (files: File[]) => void;
}

export interface ComposerSend {
  label: string;
  testId: string;
  enabled: boolean;
  onClick?: () => void;
  icon?: ReactNode;
  text?: string;
}

export interface ComposerSurfaceProps {
  binding: ComposerBinding;
  editable: boolean;
  onSend?: ((text: string) => void | Promise<void>) | undefined;
  onAttachment?: ((files: File[]) => string[] | Promise<string[]>) | undefined;
  /** Why this conversation takes no attachments: 添加附件 stays in the + menu, disabled, saying it. */
  attachBlocked?: string | undefined;
  mentionGroups?: MentionGroups | undefined;
  onPickProject?: ((project: { id: string }) => void) | undefined;
  stop?:
    | {
        available: boolean;
        onStop: () => void;
        testId?: string;
        disabled?: boolean;
        alwaysShow?: boolean;
      }
    | undefined;
  send?: ComposerSend | undefined;
  active?: boolean;
  onFocusEnter?: (() => void) | undefined;
  onFocusLeave?: (() => void) | undefined;
  onCancelReply?: (() => void) | undefined;
  sendEmpty?: boolean;
  placeholder: string;
  composerRef?: ((node: HTMLDivElement | null) => void) | undefined;
  tab?: ReactNode;
  above: ReactNode;
  below?: ReactNode;
  context?: ChiefContextUsage | null | undefined;
  running?: boolean | undefined;
  threadId?: string | null;
  /** The model and context the controls show; left out, the Coordinator thread `threadId`'s own. */
  facts?: ComposerFacts | undefined;
  handleRef?: Ref<ComposerSurfaceHandle>;
  dropActive?: boolean;
  seededFiles?: ComposerFileSeed[] | undefined;
  inputTestId?: string;
  dataSlot?: string;
  bare?: boolean;
  showStatusPill?: boolean;
  trailing?: ReactNode;
}

export const ComposerSurface = memo(function ComposerSurface({
  binding,
  editable,
  onSend,
  onAttachment,
  attachBlocked,
  mentionGroups,
  onPickProject,
  stop,
  send,
  active = true,
  onFocusEnter,
  onFocusLeave,
  onCancelReply,
  sendEmpty = false,
  placeholder,
  composerRef,
  tab,
  above,
  below,
  context = null,
  running = false,
  threadId = null,
  facts,
  handleRef,
  dropActive = false,
  seededFiles,
  inputTestId,
  dataSlot = 'composer-glass',
  bare = false,
  showStatusPill = true,
  trailing,
}: ComposerSurfaceProps) {
  const { t } = useI18n();
  const { live, teamId } = useLiveData();
  const thread = showStatusPill && facts === undefined;
  const chiefQ = useChief(teamId, live && thread, threadId);
  const historyQ = useComposerHistory(teamId, live && showStatusPill && editable);
  const voiceEnabled = live && showStatusPill && editable && binding.setDraft !== undefined;
  const machinesQ = useMachines(teamId, voiceEnabled);
  const [breakdown, setBreakdown] = useState<OarContextBreakdown | null>(null);
  const [meterOpen, setMeterOpen] = useState(false);
  const handleLoadBreakdown = useCallback(() => {
    if (!live || !thread || !threadId || !teamId) return;
    void fetchChiefContextBreakdown({ teamId, threadId }).then(
      (res) => setBreakdown(res),
      () => {},
    );
  }, [live, thread, teamId, threadId]);
  const shownContext = showStatusPill
    ? facts !== undefined
      ? facts.context
      : live
        ? chiefQ.data?.context
        : context
    : null;
  const contextPercent = showStatusPill ? contextPercentOf(shownContext) : null;
  const meterContext = contextPercent == null ? null : (shownContext ?? null);
  const contextLoading =
    showStatusPill &&
    (facts !== undefined
      ? facts.loading || (running && meterContext == null)
      : live && (chiefQ.isLoading || (running && meterContext == null)));
  const wire = useComposerWire({
    editable,
    draft: binding.draft,
    onDraftChange: binding.setDraft,
    draftPersisted: binding.persisted === true,
    onSend,
    onAttachment,
    ...(attachBlocked !== undefined ? { attachBlocked } : {}),
    ...(mentionGroups !== undefined ? { mentionGroups } : {}),
    ...(onPickProject !== undefined ? { onPickProject } : {}),
    ...(stop !== undefined ? { stop } : {}),
    sendEmpty,
    ...(historyQ.data !== undefined ? { history: historyQ.data.entries } : {}),
  });
  const {
    handlePaste,
    handleCaretMoved,
    handleCompositionStart,
    handleCompositionEnd,
    suppressedListLines,
    handleBlur,
    fileInputRef,
    openFilePicker,
    attaching,
    pendingAttachments,
    attachmentSlots,
    localPreviews,
    onPickFiles,
    inlineOpen,
    inlineCaret,
    inlineQuery,
    inlineRows,
    inlineHighlight,
    setInlineHighlight,
    inlineListboxId,
    inlineListboxRef,
    acceptInlineRow,
    editorRef,
  } = wire;
  const voice = useVoiceInput({
    teamId,
    machines: machinesQ.data,
    draft: wire.draft,
    onDraftChange: voiceEnabled ? (next) => wire.handleValueChange(next, false) : undefined,
    getSelection: () => {
      const node = editorRef.current;
      const len = wire.draft.length;
      if (!node || typeof window === 'undefined') return { start: len, end: len };
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0 || !node.contains(sel.anchorNode)) {
        return { start: len, end: len };
      }
      return {
        start: Math.min(sel.anchorOffset, sel.focusOffset, len),
        end: Math.min(Math.max(sel.anchorOffset, sel.focusOffset), len),
      };
    },
    disabled: !voiceEnabled,
  });
  const [wrappedLines, setWrappedLines] = useState(false);
  const attachRef = useRef(wire.attachFiles);
  attachRef.current = wire.attachFiles;
  useImperativeHandle(
    handleRef,
    () => ({
      focus: (options) => editorRef.current?.focus(options),
      attach: (files) => attachRef.current(files),
    }),
    [editorRef],
  );
  const attachComposer = useCallback(
    (node: HTMLDivElement | null) => {
      editorRef.current = node;
      composerRef?.(node);
    },
    [editorRef, composerRef],
  );
  useEffect(() => {
    const node = editorRef.current;
    if (!active || node === null || typeof ResizeObserver === 'undefined') {
      setWrappedLines(false);
      return;
    }
    const syncWrapped = () => setWrappedLines(node.offsetHeight > 36);
    syncWrapped();
    const observer = new ResizeObserver(syncWrapped);
    observer.observe(node);
    return () => observer.disconnect();
  }, [active, editorRef]);
  const [seeded, setSeeded] = useState(seededFiles ?? []);
  const narrow = useNarrow();
  const hasDraft =
    send !== undefined
      ? send.enabled
      : sendEmpty ||
        wire.draft !== '' ||
        wire.tokens.length > 0 ||
        pendingAttachments.some((entry) => !entry.failed);
  const noModel = showStatusPill && live && thread && coordinatorCanAnswer(chiefQ.data) === false;
  const threadModel = useThreadModelControl(thread ? threadId : null, noModel);
  const modelControl = showStatusPill ? (facts !== undefined ? facts.model : threadModel) : null;
  const modelParts = useComposerModel(
    active && showStatusPill ? modelControl : null,
    narrow,
    narrow ? undefined : { pill: true },
  );
  const showMeter =
    showStatusPill && (!live || contextPercent != null || contextLoading || running);
  useEffect(() => {
    if (narrow || !active || !showMeter) setMeterOpen(false);
  }, [narrow, active, showMeter]);
  const pillGlide = usePillHoverGlide(
    modelParts.open ? 'model' : meterOpen ? 'meter' : null,
    active && showStatusPill,
  );
  const showPlus =
    showStatusPill &&
    composerPlusVisible({
      editable,
      hasAttachment: onAttachment != null || attachBlocked !== undefined,
      narrow,
      hasModelRow: modelParts.menuRow !== null,
      showMeter,
      noModel,
    });
  const expandedShape =
    voice.active ||
    (wrappedLines && wire.draft !== '') ||
    wire.draft.includes('\n') ||
    above != null ||
    below != null ||
    attachmentSlots.length > 0 ||
    seeded.length > 0;
  const showStop =
    stop?.available === true && (stop.alwaysShow === true || (send === undefined && !hasDraft));
  const showSend = !showStop;
  const plusMenu = (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger
          render={
            <DropdownMenuTrigger
              render={
                <Button
                  variant="ghost"
                  size="icon"
                  aria-label={t('更多')}
                  data-testid="composer-plus"
                  className={
                    narrow
                      ? ROUND_HIT_CLS
                      : cn(TOOL_BTN_CLS, 'flex-none rounded-full text-foreground')
                  }
                />
              }
            />
          }
        >
          {narrow ? (
            <span
              className={`${ROUND_FACE_CLS} group-hover/round:bg-(--menu-hover) group-aria-expanded/round:bg-(--menu-hover)`}
            >
              <Plus className="size-5" />
            </span>
          ) : (
            <Plus className="size-4.5" />
          )}
        </TooltipTrigger>
        <TooltipContent side="top" sideOffset={8}>
          {t('更多')}
        </TooltipContent>
      </Tooltip>
      <KeyedMenuContent
        side="top"
        sideOffset={6}
        aria-label={t('更多')}
        finalFocus={editorRef}
        className={MENU_CONTENT_CLS}
      >
        <KeyedMenuItem
          shortcut="A"
          disabled={attaching || onAttachment == null || !editable || noModel}
          reason={noModel ? t('先接入模型') : attachBlocked}
          onClick={openFilePicker}
        >
          <Paperclip className="size-5" />
          {t('添加附件')}
        </KeyedMenuItem>
        {narrow && (showMeter || modelParts.menuRow !== null) && (
          <>
            <DropdownMenuSeparator />
            {showMeter && (
              <ContextMeterLine context={meterContext} running={running} loading={contextLoading} />
            )}
            {modelParts.menuRow}
          </>
        )}
      </KeyedMenuContent>
    </DropdownMenu>
  );
  return (
    <div
      hidden={!active}
      inert={!active}
      aria-hidden={active ? undefined : true}
      data-slot={bare ? undefined : 'home-composer'}
      data-narrow={narrow || undefined}
      data-reload-safe={binding.persisted === true ? '' : undefined}
      className={bare ? 'flex min-h-0 flex-col' : HOME_COMPOSER_CLS}
    >
      {tab}
      {(voice.phase === 'fallback' || voice.phase === 'error') && voice.error !== null && (
        <VoiceFallbackNotice
          phase={voice.phase}
          error={voice.error}
          onUseSystemSpeech={voice.startSystemSpeech}
          onCancel={voice.dismiss}
        />
      )}
      <ComposerGlass
        dataSlot={dataSlot}
        expanded={expandedShape}
        dropActive={dropActive && active && attachBlocked === undefined}
        onPointerDown={(event) => {
          if (!editable || event.button !== 0) return;
          const target = event.target;
          if (!(target instanceof Element)) return;
          const onShellPadding =
            target === event.currentTarget ||
            target.getAttribute('data-slot') === 'composer-glass-body';
          const onInputRowSpace =
            target.closest('[data-slot="composer-input-row"]') !== null &&
            target.closest(
              'button, a, input, textarea, [role="button"], [role="combobox"], [role="listbox"], [role="menu"], [data-compose-target], [data-slot="composer-status-pill"]',
            ) === null;
          if (!onShellPadding && !onInputRowSpace) return;
          if (event.pointerType === 'mouse') event.preventDefault();
          editorRef.current?.focus({ preventScroll: true });
        }}
        className={cn(
          !bare && active && 'chief-composer',
          bare ? 'px-3.5 py-2.25' : narrow ? 'px-2 py-2' : 'px-3.5 py-2.25',
        )}
      >
        {!bare && narrow && modelParts.chip}
        {above}
        <ComposerAttachments
          slots={attachmentSlots}
          previews={localPreviews}
          onRemove={wire.removeToken}
          onDismissPending={wire.dismissPending}
          seeded={seeded}
          onDismissSeeded={(index) => setSeeded((current) => current.filter((_, i) => i !== index))}
        />
        {voice.active && (
          <VoiceStatusStrip
            phase={voice.phase}
            seconds={voice.seconds}
            level={voice.level}
            machineName={voice.activeMachineName}
            usingSystemSpeech={voice.usingSystemSpeech}
            onFinish={voice.finish}
            onCancel={voice.cancel}
          />
        )}
        <div data-slot="composer-input-row" className="flex items-end gap-2">
          {showPlus && plusMenu}
          <div className="relative min-w-0 flex-1">
            <PlainEditor
              ref={attachComposer}
              data-testid={active ? (inputTestId ?? 'chief-composer-input') : undefined}
              data-compose-target=""
              className={`min-h-7 max-h-30 overflow-y-auto px-0.5 py-0.75 font-sans ${CHAT_BODY_CLS} md:text-ui tabular-nums outline-none focus-visible:outline-none ${MENTION_EDITOR_CLS}`}
              readOnly={!editable}
              value={wire.draft}
              onValueChange={wire.handleValueChange}
              onKeyDown={(event) => {
                if (
                  onCancelReply !== undefined &&
                  !isImeComposing(event) &&
                  event.key === 'Escape' &&
                  wire.draft === '' &&
                  wire.tokens.length === 0
                ) {
                  event.preventDefault();
                  onCancelReply();
                  return;
                }
                wire.handleKeyDown(event);
              }}
              onPaste={handlePaste}
              onKeyUp={handleCaretMoved}
              onClick={handleCaretMoved}
              onSelect={handleCaretMoved}
              onCompositionStart={handleCompositionStart}
              onCompositionEnd={handleCompositionEnd}
              onFocus={onFocusEnter}
              onBlur={(event) => {
                handleBlur();
                const node = event.currentTarget;
                if (node.isConnected && node.checkVisibility()) onFocusLeave?.();
              }}
              placeholder={placeholder}
              aria-label={placeholder}
              {...(inlineOpen
                ? {
                    role: 'combobox',
                    'aria-expanded': true,
                    'aria-controls': inlineListboxId,
                    'aria-autocomplete': 'list' as const,
                  }
                : {})}
              {...(inlineOpen && inlineHighlight != null
                ? { 'aria-activedescendant': `${inlineListboxId}-opt-${inlineHighlight}` }
                : {})}
            />
            {wire.draft === '' && (
              <span
                aria-hidden
                data-testid={active ? 'chief-composer-placeholder' : undefined}
                className={`pointer-events-none absolute inset-x-0 top-0 truncate px-0.5 py-0.75 font-sans ${CHAT_BODY_CLS} tabular-nums text-(--text-secondary)`}
              >
                {dropActive ? (attachBlocked ?? t('松开即可添加附件')) : placeholder}
              </span>
            )}
            <MentionHighlight
              text={wire.draft}
              registry={wire.mentionRegistry}
              editorRef={wire.editorRef}
              suppressedListLines={suppressedListLines}
            />
            <MentionInline
              open={inlineOpen}
              rows={inlineRows}
              caret={inlineCaret}
              query={inlineQuery}
              highlight={inlineHighlight}
              onHover={setInlineHighlight}
              onPick={acceptInlineRow}
              listboxRef={inlineListboxRef}
              listboxId={inlineListboxId}
            />
          </div>
          {trailing}
          {voiceEnabled && (
            <VoiceMicButton
              phase={voice.phase}
              disabled={!editable}
              className={narrow ? ROUND_HIT_CLS : cn(TOOL_BTN_CLS, 'flex-none rounded-full')}
              onClick={() => (voice.active ? voice.finish() : void voice.start())}
            />
          )}
          {!narrow && (modelParts.chip !== null || showMeter) && (
            <div
              ref={pillGlide.trackRef}
              data-slot="composer-status-pill"
              data-testid="composer-status-pill"
              data-engaged={pillGlide.engaged ? 'true' : undefined}
              data-open={pillGlide.isOpen ? 'true' : undefined}
              {...pillGlide.bind}
              className="relative inline-flex h-7 min-w-0 max-w-[clamp(7rem,calc(100cqi-17rem),26rem)] shrink items-center gap-0.5 overflow-hidden rounded-full p-0.5"
            >
              <span
                aria-hidden="true"
                data-slot="composer-pill-indicator"
                data-visible={pillGlide.indicator.visible ? 'true' : 'false'}
                data-glide={pillGlide.indicator.glide ? 'true' : 'false'}
                style={
                  pillGlide.indicator.height > 0
                    ? {
                        left: `${pillGlide.indicator.left}px`,
                        right: `${pillGlide.indicator.right}px`,
                        top: `${pillGlide.indicator.top}px`,
                        height: `${pillGlide.indicator.height}px`,
                      }
                    : { width: 0, height: 0 }
                }
              />
              {modelParts.chip}
              {modelParts.chip !== null && showMeter && (
                <span
                  aria-hidden="true"
                  data-slot="composer-pill-divider"
                  className="relative z-1 h-3 w-px flex-none rounded-full bg-border"
                />
              )}
              {showMeter && (
                <ContextMeterRing
                  inPill
                  context={meterContext}
                  running={running}
                  loading={contextLoading}
                  breakdown={breakdown}
                  onPopoverOpenChange={setMeterOpen}
                  onLoadBreakdown={live && thread && threadId ? handleLoadBreakdown : undefined}
                />
              )}
            </div>
          )}
          {showStop && (
            <IconTooltip
              label={t('停止')}
              trigger={
                <Button
                  variant="ghost"
                  size="icon"
                  data-testid={stop?.testId ?? 'chief-composer-stop'}
                  aria-label={t('停止')}
                  disabled={stop?.disabled}
                  className={
                    !bare && narrow ? cn(ROUND_HIT_CLS, 'ml-auto') : cn(STOP_BTN_CLS, 'ml-auto')
                  }
                  onClick={() => stop?.onStop()}
                />
              }
            >
              {!bare && narrow ? (
                <span className={cn(ROUND_FACE_CLS, 'bg-foreground text-background')}>
                  <Square className="size-3 fill-current" />
                </span>
              ) : (
                <Square className="size-3 fill-current" />
              )}
            </IconTooltip>
          )}
          {showSend && (
            <IconTooltip
              label={send?.label ?? t('发送')}
              trigger={
                <Button
                  variant={
                    send?.text === undefined && (bare || !narrow) && hasDraft ? 'primary' : 'ghost'
                  }
                  size={send?.text !== undefined ? 'sm' : 'icon'}
                  data-testid={send?.testId ?? 'chief-composer-send'}
                  disabled={send !== undefined && !send.enabled}
                  className={
                    send?.text !== undefined
                      ? cn(
                          'ml-auto h-7 flex-none cursor-pointer gap-1 px-2 text-ui font-normal pointer-coarse:h-11',
                          hasDraft ? 'text-foreground' : 'text-content-secondary',
                        )
                      : !bare && narrow
                        ? cn(ROUND_HIT_CLS, 'ml-auto')
                        : cn(
                            SEND_BTN_CLS,
                            bare && 'pointer-coarse:size-11',
                            !hasDraft && SEND_OFF_CLS,
                          )
                  }
                  onClick={() => (send?.onClick ?? wire.send)()}
                />
              }
            >
              {send?.text !== undefined ? (
                <>
                  {send.icon}
                  {send.text}
                </>
              ) : !bare && narrow ? (
                <span
                  className={cn(
                    ROUND_FACE_CLS,
                    hasDraft
                      ? 'bg-primary text-primary-foreground'
                      : 'bg-tonal text-content-secondary',
                  )}
                >
                  <ArrowUp className={SEND_ICON_CLS} />
                </span>
              ) : (
                <ArrowUp className={SEND_ICON_CLS} />
              )}
            </IconTooltip>
          )}
        </div>
        {below}
        {/* deliberate-native: hidden file picker trigger (display:none, opened programmatically); the visible skin is the attachment Button */}
        {onAttachment != null && (
          <input
            ref={fileInputRef}
            type="file"
            multiple
            style={{ display: 'none' }}
            onChange={onPickFiles}
            accept={ATTACHMENT_ACCEPT}
          />
        )}
      </ComposerGlass>
    </div>
  );
});
