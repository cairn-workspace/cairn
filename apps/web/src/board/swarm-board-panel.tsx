import {
  extractBoardMentions,
  type TodoBoardAttachment,
  type TodoBoardMessage,
  type TodoBoardSenderKind,
  type TodoBoardStatusTag,
} from '@cairn/shared';
import { cn } from 'cn';
import {
  Activity,
  ArrowLeft,
  ArrowRight,
  Bot,
  MessageSquareText,
  PencilLine,
  ShieldCheck,
  User,
} from 'lucide-react';
import {
  type FormEvent,
  type KeyboardEvent,
  type ReactNode,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useLocation } from 'react-router';
import { clockTime } from '../api/mappers.js';
import { useLiveData } from '../api/provider.js';
import { usePostTodoBoardMessage, useTodoBoard } from '../api/todo-board.js';
import {
  swarmMemberRoleKey,
  swarmMemberStateMeta,
  swarmStageLabel,
  swarmStageMeta,
} from '../chief/swarm-capsule.js';
import { EmptyState } from '../components/empty-state.js';
import { IconTooltip, PANE_ICON_BTN, TOOLBAR_GLYPH_OPEN } from '../components/icon-tooltip.js';
import { QueryBoundary } from '../components/query-state.js';
import { SegmentedTabs } from '../components/segmented.js';
import { Badge } from '../components/ui/badge.js';
import { Button } from '../components/ui/button.js';
import { Skeleton } from '../components/ui/skeleton.js';
import { Textarea } from '../components/ui/textarea.js';
import { AttachmentChip } from '../detail/attachment-chip.js';
import type { TodoRecord } from '../fixtures/records.js';
import { resolveScenario } from '../fixtures/scenario.js';
import { useI18n } from '../i18n/provider.js';
import { artifactKey } from './artifact/artifact-route.js';
import { DrawerHead } from './drawer-head.js';
import { mediaKindOf, OpenFileContext } from './file-pane.js';

const MENTION_SPLIT_RE = /(@[A-Za-z][A-Za-z0-9_-]{0,31})/g;
const DEFAULT_MENTION_TARGETS = ['author', 'verifier'] as const;

export function boardStatusTagMeta(tag: TodoBoardStatusTag): {
  labelKey: string;
  className: string;
} | null {
  switch (tag) {
    case 'ready':
      return {
        labelKey: '待复核',
        className: 'bg-tint-working text-tint-working-ink',
      };
    case 'bounce':
      return {
        labelKey: '打回',
        className: 'bg-tint-wait text-tint-wait-ink',
      };
    case 'done':
      return {
        labelKey: '通过',
        className: 'bg-tint-quiet text-running-text',
      };
    case 'note':
      return null;
  }
}

export function resolveBoardAttachments(message: TodoBoardMessage): TodoBoardAttachment[] {
  const byId = new Map<string, TodoBoardAttachment>();
  for (const att of message.attachments ?? []) {
    byId.set(att.id, att);
  }
  const out: TodoBoardAttachment[] = [];
  const seen = new Set<string>();
  for (const id of message.attachmentIds) {
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(byId.get(id) ?? { id, fileName: id });
  }
  for (const att of message.attachments ?? []) {
    if (seen.has(att.id)) continue;
    seen.add(att.id);
    out.push(att);
  }
  return out;
}

export function insertBoardMention(draft: string, handle: string): string {
  const token = `@${handle}`;
  if (draft.trim() === '') return `${token} `;
  if (draft.includes(token)) return draft;
  const suffix = /\s$/.test(draft) ? '' : ' ';
  return `${draft}${suffix}${token} `;
}

function SenderIcon({ kind }: { kind: TodoBoardSenderKind }) {
  const cls = 'size-3.5 flex-none text-content-secondary';
  switch (kind) {
    case 'author':
      return <PencilLine aria-hidden="true" className={cls} strokeWidth={1.75} />;
    case 'verifier':
      return <ShieldCheck aria-hidden="true" className={cls} strokeWidth={1.75} />;
    case 'owner':
      return <User aria-hidden="true" className={cls} strokeWidth={1.75} />;
    case 'chief':
      return <Bot aria-hidden="true" className={cls} strokeWidth={1.75} />;
    case 'monitor':
      return <Activity aria-hidden="true" className={cls} strokeWidth={1.75} />;
  }
}

function BoardMessageBody({ body }: { body: string }) {
  const parts = body.split(MENTION_SPLIT_RE);
  return (
    <p
      data-testid="swarm-board-message-body"
      className="m-0 select-text whitespace-pre-wrap break-words text-ui leading-5.5 text-foreground"
    >
      {parts.map((part, idx) =>
        part.startsWith('@') && part.length > 1 ? (
          <span key={idx} className="font-medium text-(--chat-link)">
            {part}
          </span>
        ) : (
          part
        ),
      )}
    </p>
  );
}

function BoardAttachmentStrip({
  attachments,
  live,
  search,
}: {
  attachments: readonly TodoBoardAttachment[];
  live: boolean;
  search: string;
}) {
  const openFile = useContext(OpenFileContext);
  const { t } = useI18n();
  if (attachments.length === 0) return null;
  const fixtureAttachments = live
    ? undefined
    : resolveScenario(new URLSearchParams(search)).attachments;
  return (
    <div
      data-testid="swarm-board-attachments"
      className="mt-1 flex gap-2 overflow-x-auto snap-x snap-mandatory pb-0.5"
    >
      {attachments.map((att) => {
        const key = artifactKey(att.id, att.fileName);
        const isImage =
          mediaKindOf({ name: att.fileName, key }) === 'image' ||
          (att.mimeType?.startsWith('image/') ?? false);
        const handleOpen =
          openFile === undefined ? undefined : () => openFile({ name: att.fileName, key });
        if (isImage) {
          const thumbSrc =
            fixtureAttachments?.[att.id]?.src ??
            `/api/attachments/${encodeURIComponent(att.id)}?w=360`;
          return (
            <Button
              key={att.id}
              type="button"
              variant="ghost"
              data-testid="swarm-board-attachment-image"
              aria-label={t('查看大图：{name}', { name: att.fileName })}
              title={att.fileName}
              onClick={handleOpen}
              className="relative h-24 w-38 shrink-0 snap-start overflow-hidden rounded-(--radius-control) border border-border bg-card p-0 hover:bg-card"
            >
              <img
                src={thumbSrc}
                alt={att.fileName}
                loading="lazy"
                decoding="async"
                className="size-full object-cover [-webkit-user-drag:none]"
              />
            </Button>
          );
        }
        return (
          <div key={att.id} className="shrink-0 snap-start">
            <AttachmentChip name={att.fileName} attachmentKey={key} onOpen={handleOpen} />
          </div>
        );
      })}
    </div>
  );
}

function SwarmBoardSkeleton() {
  return (
    <div data-testid="swarm-board-skeleton" aria-hidden="true" className="flex flex-col gap-3">
      {[0, 1, 2].map((item) => (
        <div
          key={item}
          className="flex flex-col gap-2 rounded-(--radius-card) bg-group px-3.5 py-3"
        >
          <div className="flex items-center justify-between gap-2">
            <Skeleton className="h-3.5 w-32 rounded-(--radius-tile)" />
            <Skeleton className="h-3 w-10 rounded-(--radius-tile)" />
          </div>
          <Skeleton className="h-4 w-full rounded-(--radius-tile)" />
          <Skeleton className="h-4 w-3/4 rounded-(--radius-tile)" />
        </div>
      ))}
    </div>
  );
}

export interface SwarmBoardPanelProps {
  todo: TodoRecord;
  onBack: () => void;
  onClose: () => void;
  onSwitchToThread?: (() => void) | undefined;
  toolbarSlot: ReactNode;
  readOnly?: boolean;
}

export function SwarmBoardPanel({
  todo,
  onBack,
  onClose,
  onSwitchToThread,
  toolbarSlot,
  readOnly = false,
}: SwarmBoardPanelProps) {
  const { t } = useI18n();
  const { live, teamId } = useLiveData();
  const { search } = useLocation();
  const boardQuery = useTodoBoard(todo.id, true);
  const postMutation = usePostTodoBoardMessage(todo.id, teamId ?? todo.teamId);
  const [draft, setDraft] = useState('');
  const [sendError, setSendError] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const timelineRef = useRef<HTMLDivElement | null>(null);

  const board = boardQuery.data;
  const summary = board?.summary ?? todo.swarm ?? null;
  const members = useMemo(() => {
    if (board !== undefined && board.members.length > 0) return board.members;
    return summary?.members ?? [];
  }, [board, summary]);
  const messages = board?.messages ?? [];
  const mentionTargets = useMemo(() => {
    const names = members
      .map((member) => member.name)
      .filter((name) => name !== '' && name.toLowerCase() !== 'owner');
    if (names.length > 0) return [...new Set(names)];
    return [...DEFAULT_MENTION_TARGETS];
  }, [members]);

  useEffect(() => {
    const el = timelineRef.current;
    if (el === null) return;
    el.scrollTop = el.scrollHeight;
  }, [messages.length]);

  const handleInsertMention = (handle: string) => {
    if (readOnly) return;
    setDraft((prev) => insertBoardMention(prev, handle));
    setSendError(false);
    inputRef.current?.focus();
  };

  const submitMessage = () => {
    const trimmed = draft.trim();
    if (trimmed === '' || postMutation.isPending || readOnly) return;
    setSendError(false);
    const mentions = extractBoardMentions(trimmed);
    postMutation.mutate(
      {
        body: trimmed,
        ...(mentions.length > 0 ? { mentions } : {}),
        statusTag: 'note',
      },
      {
        onSuccess: () => {
          setDraft('');
        },
        onError: () => {
          setSendError(true);
        },
      },
    );
  };

  const handleSubmit = (event: FormEvent) => {
    event.preventDefault();
    submitMessage();
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
    event.preventDefault();
    submitMessage();
  };

  const stageMeta = summary !== null ? swarmStageMeta(summary) : null;

  return (
    <div
      data-testid="swarm-board-panel"
      data-todo-id={todo.id}
      className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden"
    >
      <DrawerHead toolbarSlot={toolbarSlot} onClose={onClose}>
        <IconTooltip
          label={t('返回')}
          side="bottom"
          trigger={
            <Button
              type="button"
              variant="ghost"
              size="icon"
              data-testid="task-stream-back"
              aria-label={t('返回')}
              onClick={onBack}
              className={PANE_ICON_BTN}
            />
          }
        >
          <ArrowLeft aria-hidden="true" {...TOOLBAR_GLYPH_OPEN} />
        </IconTooltip>
        <h2
          data-testid="swarm-board-title"
          className="m-0 min-w-0 flex-1 truncate px-1 text-ui leading-5 font-medium text-foreground"
        >
          {todo.title}
        </h2>
        {onSwitchToThread !== undefined && (
          <SegmentedTabs
            quiet
            value="board"
            label={t('任务视图')}
            onChange={(next) => {
              if (next === 'thread') onSwitchToThread();
            }}
            className="mr-1 h-6 flex-none group-data-horizontal/tabs:h-6"
            optionHandle="h-6 px-2 text-caption"
            options={[
              { value: 'board', label: t('黑板'), testId: 'swarm-view-tab-board' },
              { value: 'thread', label: t('对话'), testId: 'swarm-view-tab-thread' },
            ]}
          />
        )}
      </DrawerHead>

      {(stageMeta !== null || members.length > 0) && (
        <div
          data-testid="swarm-board-roster"
          className="flex flex-none flex-wrap items-center gap-1.5 border-b border-border-subtle px-3 py-2"
        >
          {summary !== null && stageMeta !== null && (
            <span
              data-testid="swarm-board-stage"
              data-stage={summary.stage}
              className={cn(
                'inline-flex h-6 shrink-0 items-center gap-1.5 rounded-full px-2 text-caption font-medium tabular-nums',
                stageMeta.badgeClass,
              )}
            >
              <span
                aria-hidden="true"
                className={cn('size-1.5 flex-none rounded-full', stageMeta.dotClass)}
              />
              <span>{swarmStageLabel(summary, t)}</span>
              {summary.tier !== undefined && (
                <span className="text-content-faint">{summary.tier}</span>
              )}
            </span>
          )}
          {members.map((member) => {
            const stateMeta = swarmMemberStateMeta(member.state);
            return (
              <Button
                key={`${member.role}:${member.name}`}
                type="button"
                variant="ghost"
                size="xs"
                data-testid="swarm-member-pill"
                data-member-name={member.name}
                data-member-state={member.state}
                disabled={readOnly}
                onClick={() => handleInsertMention(member.name)}
                className="h-6 max-w-full rounded-full bg-group px-2 text-caption font-normal text-foreground hover:bg-(--menu-hover) pointer-coarse:h-11"
              >
                <span
                  aria-hidden="true"
                  className={cn('size-1.5 flex-none rounded-full', stateMeta.dotClass)}
                />
                <span className="truncate font-medium">{t(swarmMemberRoleKey(member.role))}</span>
                <span className={cn('flex-none', stateMeta.inkClass)}>{t(stateMeta.labelKey)}</span>
                {member.readOnly === true && (
                  <span className="flex-none text-content-faint">{t('只读')}</span>
                )}
              </Button>
            );
          })}
        </div>
      )}

      <div
        ref={timelineRef}
        data-testid="swarm-board-timeline"
        className="flex min-h-0 flex-1 flex-col overflow-x-hidden overflow-y-auto overscroll-contain px-3 py-3"
      >
        <QueryBoundary
          query={boardQuery}
          isEmpty={messages.length === 0}
          loadingLabel={t('正在加载黑板')}
          errorTitle={t('未能加载黑板')}
          skeleton={<SwarmBoardSkeleton />}
          empty={
            <EmptyState
              testId="swarm-board-empty"
              icon={MessageSquareText}
              title={t('暂无黑板动态')}
              description={t('协作开始后，编写与复核动态将按顺序记录在这里。')}
              className="py-10"
            />
          }
        >
          <div className="flex flex-col gap-3">
            {messages.map((message) => {
              const tagMeta = boardStatusTagMeta(message.statusTag);
              const attachments = resolveBoardAttachments(message);
              return (
                <article
                  key={message.id}
                  data-testid="swarm-board-message"
                  data-seq={message.seq}
                  data-sender-kind={message.senderKind}
                  data-status-tag={message.statusTag}
                  className="flex min-w-0 flex-col gap-1.5 rounded-(--radius-card) bg-group px-3.5 py-2.5"
                >
                  <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                      <span
                        data-testid="swarm-board-seq"
                        className="font-mono text-caption text-content-faint tabular-nums"
                      >
                        {`#${message.seq}`}
                      </span>
                      <SenderIcon kind={message.senderKind} />
                      <span className="truncate text-caption font-medium text-foreground">
                        {t(swarmMemberRoleKey(message.senderKind))}
                      </span>
                      {message.mentions.length > 0 && (
                        <span
                          data-testid="swarm-board-mentions"
                          className="inline-flex min-w-0 flex-wrap items-center gap-1 text-caption font-medium text-(--chat-link)"
                        >
                          <ArrowRight
                            aria-hidden="true"
                            className="size-3 flex-none text-content-faint"
                            strokeWidth={1.75}
                          />
                          {message.mentions.map((handle) => (
                            <span key={handle}>{`@${handle}`}</span>
                          ))}
                        </span>
                      )}
                      {tagMeta !== null && (
                        <Badge
                          data-testid="swarm-board-tag"
                          variant="secondary"
                          className={cn('h-5 px-1.5 text-caption font-medium', tagMeta.className)}
                        >
                          {t(tagMeta.labelKey)}
                        </Badge>
                      )}
                    </div>
                    <span className="flex-none text-caption text-content-faint tabular-nums">
                      {clockTime(message.createdAt)}
                    </span>
                  </div>
                  <BoardMessageBody body={message.body} />
                  <BoardAttachmentStrip attachments={attachments} live={live} search={search} />
                </article>
              );
            })}
          </div>
        </QueryBoundary>
      </div>

      {!readOnly && (
        <form
          data-testid="swarm-board-composer"
          onSubmit={handleSubmit}
          className="flex flex-none flex-col gap-2 border-t border-border-subtle px-3 py-2.5"
        >
          <div className="flex flex-wrap items-center gap-1.5">
            {mentionTargets.map((handle) => (
              <Button
                key={handle}
                type="button"
                variant="ghost"
                size="xs"
                data-testid="swarm-composer-mention"
                data-handle={handle}
                onClick={() => handleInsertMention(handle)}
                className="h-6 rounded-full bg-group px-2 text-caption font-medium text-content-secondary hover:bg-(--menu-hover) hover:text-foreground pointer-coarse:h-11"
              >
                {`@${handle}`}
              </Button>
            ))}
          </div>
          <div className="flex items-end gap-2">
            <Textarea
              ref={inputRef}
              data-testid="swarm-composer-input"
              aria-label={t('向黑板发送补充说明')}
              value={draft}
              onChange={(event) => {
                setDraft(event.target.value);
                if (sendError) setSendError(false);
              }}
              onKeyDown={handleKeyDown}
              rows={2}
              placeholder={t('输入补充说明，可选择上方成员标签定向唤醒…')}
              className="min-h-10 max-h-28 flex-1 resize-none border-border text-ui leading-5.5"
            />
            <Button
              type="submit"
              variant="primary"
              size="sm"
              data-testid="swarm-composer-send"
              disabled={draft.trim() === '' || postMutation.isPending}
              className="h-8 flex-none pointer-coarse:h-11"
            >
              {postMutation.isPending ? t('发送中…') : t('发送')}
            </Button>
          </div>
          {sendError && (
            <p
              role="alert"
              data-testid="swarm-composer-error"
              className="m-0 text-caption text-destructive"
            >
              {t('未能发送消息，请重试。')}
            </p>
          )}
        </form>
      )}
    </div>
  );
}
