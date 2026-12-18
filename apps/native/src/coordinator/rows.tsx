import type { Phase } from '@cairn/shared';
import { computed, type JSX, Text, View } from 'nsh';
import { TextView } from 'nsh/base';
import { liveTextStore } from '../../../web/src/api/live-thinking.js';
import { timeDividerLabel } from '../../../web/src/lib/message-time.js';
import { taskStatus } from '../../../web/src/phase.js';
import { lang, route } from '../shell/state.js';
import { color, radii } from '../theme/theme.js';
import { Icon } from './Icon.js';
import { activeThread, activityText, type DisplayRow, knownIds } from './model.js';
import { paint } from './palette.js';
import { liveTick, outbox, tasksView } from './store.js';
import { t } from './t.js';

const CHAT_FONT = 14;
const CHAT_LINE = 22;
const BUBBLE_RADIUS = 18;
const RUN_RADIUS = radii.tile;
const USER_MAX = 672;

const phaseByTodo = computed(() => {
  const map = new Map<string, Phase>();
  for (const entry of tasksView().entries) map.set(entry.todo.id, entry.todo.phase as Phase);
  return map;
});

const TODO_LINK = /\[([^\]\n]+)\]\(todo:([A-Za-z0-9_-]+)\)/g;
const escapeHtml = (text: string) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export function withTaskTags(markdown: string): string {
  return markdown.replace(
    TODO_LINK,
    (_, label: string, id: string) => `<task id="${id}">${escapeHtml(label)}</task>`,
  );
}

const EXTENSIONS = [{ name: 'task', tag: 'task' }];

function glyphFor(phase: Phase | undefined): { name: string; ink: string; spin: boolean } {
  switch (phase) {
    case 'planning':
    case 'building':
      return { name: 'glyph-working', ink: color('tintWorkingInk'), spin: true };
    case 'confirm':
    case 'needs_input':
    case 'waiting_merge':
      return { name: 'glyph-attention', ink: color('tintWaitInk'), spin: false };
    case 'done':
      return { name: 'glyph-done', ink: color('tintQuietInk'), spin: false };
    case 'failed':
      return { name: 'glyph-failed', ink: color('tintFailInk'), spin: false };
    case 'stopped':
    case 'closed':
      return { name: 'glyph-closed', ink: color('tintQuietInk'), spin: false };
    default:
      return { name: 'glyph-todo', ink: paint('textSecondary'), spin: false };
  }
}

const INLINE_STATUS = new Set<Phase>([
  'planning',
  'building',
  'confirm',
  'needs_input',
  'waiting_merge',
  'failed',
]);

function statusInk(phase: Phase): string {
  switch (taskStatus(phase).tone) {
    case 'running':
      return color('running');
    case 'confirm':
      return color('tintWaitInk');
    case 'failed':
      return color('tintFailInk');
    default:
      return color('tintQuietInk');
  }
}

export function TaskChip(props: { todoId: string; label: string }) {
  const phase = () => phaseByTodo().get(props.todoId);
  const glyph = () => glyphFor(phase());
  return (
    <View
      testID="task-mention"
      role="link"
      accessibilityLabel={props.label}
      onPress={() => route.set(`/app?thread=${encodeURIComponent(props.todoId)}`)}
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
        maxWidth: 380,
        paddingHorizontal: 6,
        paddingVertical: 1,
        marginHorizontal: 2,
        borderRadius: radii.tile,
        backgroundColor: color('group'),
      }}
      hoverStyle={{ backgroundColor: color('menuHover') }}
    >
      <View style={{ width: 14, height: 14 }}>
        <Icon name={glyph().name} size={14} color={glyph().ink} />
        <If when={glyph().spin}>
          <View style={{ position: 'absolute', left: 0, top: 0 }}>
            <Icon name="glyph-working-arc" size={14} color={glyph().ink} spin />
          </View>
        </If>
      </View>
      <Text
        style={{
          flexShrink: 1,
          numberOfLines: 1,
          fontSize: 13,
          fontWeight: '500',
          color: color('ink'),
        }}
      >
        {props.label}
      </Text>
      <If when={phase() !== undefined && INLINE_STATUS.has(phase() as Phase)}>
        <Text style={{ fontSize: 12, color: statusInk(phase() as Phase) }}>
          {t(taskStatus(phase() as Phase).word)}
        </Text>
      </If>
    </View>
  );
}

function markdownStyles() {
  return {
    root: { fontSize: CHAT_FONT, lineHeight: CHAT_LINE, color: color('ink') },
    paragraph: { marginBottom: 8 },
    code: { backgroundColor: color('group'), borderRadius: 4, fontSize: 13 },
    codeBlock: { backgroundColor: color('group'), borderRadius: radii.control, marginVertical: 6 },
    codeBlockCode: { fontSize: 12.5, lineHeight: 19 },
    listItem: { marginBottom: 2 },
    heading: { fontWeight: '600' as const, marginTop: 6, marginBottom: 4 },
  };
}

function openLink(url: string) {
  if (url.startsWith('/app')) route.set(url);
}

export function Markdown(props: { text: string; streaming?: boolean }) {
  return (
    <TextView
      markdown={withTaskTags(props.text)}
      options={props.streaming === true ? { streaming: true } : undefined}
      extensions={EXTENSIONS}
      renderCustom={(node) => (
        <TaskChip todoId={node.attributes?.id ?? ''} label={node.text ?? ''} />
      )}
      styles={markdownStyles()}
      selectable
      links="open"
      onLinkPress={({ url }) => openLink(url)}
      codeBlockActions={[{ id: 'copy', label: t('复制') }]}
    />
  );
}

function Bubble(props: {
  side: 'user' | 'reply';
  joinsPrev: boolean;
  joinsNext: boolean;
  children: JSX.Element;
  testID: string;
  fill?: boolean;
}) {
  const user = props.side === 'user';
  const outer = BUBBLE_RADIUS;
  const top = props.joinsPrev ? RUN_RADIUS : outer;
  const bottom = props.joinsNext ? RUN_RADIUS : outer;
  return (
    <View
      testID={props.testID}
      style={{
        alignSelf: user ? 'flex-end' : 'flex-start',
        maxWidth: user ? USER_MAX : '100%',
        paddingHorizontal: 16,
        paddingVertical: 8,
        backgroundColor: user ? paint('bubble') : paint('replyBubble'),
        borderTopLeftRadius: user ? outer : top,
        borderBottomLeftRadius: user ? outer : bottom,
        borderTopRightRadius: user ? top : outer,
        borderBottomRightRadius: user ? bottom : outer,
      }}
    >
      {props.children}
    </View>
  );
}

function Divider(props: { at: number }) {
  return (
    <View
      testID="time-divider"
      style={{
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
        marginTop: 14,
        marginBottom: 10,
      }}
    >
      <View style={{ flex: 1, height: 1, backgroundColor: color('divider') }} />
      <Text style={{ fontSize: 11, color: color('ink3') }}>
        {timeDividerLabel(props.at, Date.now(), lang(), t)}
      </Text>
      <View style={{ flex: 1, height: 1, backgroundColor: color('divider') }} />
    </View>
  );
}

function UserRow(props: { row: () => DisplayRow }) {
  const item = () => props.row().item as Extract<DisplayRow['item'], { kind: 'user' }>;
  const failed = () => item().delivery === 'failed';
  return (
    <View selectable style={{ alignItems: 'flex-end' }}>
      <Bubble
        testID="chief-user-bubble"
        side="user"
        joinsPrev={props.row().joinsPrev}
        joinsNext={props.row().joinsNext}
      >
        <Text
          style={{
            fontSize: CHAT_FONT,
            lineHeight: CHAT_LINE,
            color: color('ink'),
            opacity: item().delivery === 'sending' ? 0.72 : 1,
          }}
        >
          {item().text}
        </Text>
      </Bubble>
      <If when={item().pending === 'steering'}>
        <Text style={{ fontSize: 11, color: color('ink3'), marginTop: 3 }}>{t('已插入')}</Text>
      </If>
      <If when={failed()}>
        <View style={{ flexDirection: 'row', gap: 8, marginTop: 4 }}>
          <Text style={{ fontSize: 12, color: color('danger') }}>{t('没发出去')}</Text>
          <Text
            testID="chief-send-retry"
            role="button"
            onPress={() => {
              const key = item().outboxKey;
              if (key !== undefined) outbox.retry(key);
            }}
            style={{ fontSize: 12, color: color('link') }}
          >
            {t('重试')}
          </Text>
        </View>
      </If>
    </View>
  );
}

function robotText(item: Extract<DisplayRow['item'], { kind: 'robot' }>): string {
  if (item.markdown != null) return item.markdown;
  if (item.plain != null) return t(item.plain.key, item.plain.vars);
  const paragraphs = (item.paragraphs ?? []).map((p) =>
    p
      .map((seg) =>
        seg.todo !== undefined
          ? seg.text
          : seg.code
            ? `\`${seg.text}\``
            : seg.strong
              ? `**${seg.text}**`
              : seg.text,
      )
      .join(''),
  );
  const bullets = (item.bullets ?? []).map(
    (b) => `- ${b.map((seg) => (seg.code ? `\`${seg.text}\`` : seg.text)).join('')}`,
  );
  return [...paragraphs, bullets.join('\n')].filter((part) => part !== '').join('\n\n');
}

function StartedTasks(props: { ids: readonly string[] }) {
  const titleOf = (id: string) =>
    tasksView().entries.find((entry) => entry.todo.id === id)?.todo.title ?? id;
  return (
    <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 6 }}>
      <Each of={props.ids as string[]} key={(id: string) => id}>
        {(id) => <TaskChip todoId={id()} label={titleOf(id())} />}
      </Each>
    </View>
  );
}

function RobotRow(props: { row: () => DisplayRow }) {
  const item = () => props.row().item as Extract<DisplayRow['item'], { kind: 'robot' }>;
  return (
    <View style={{ alignItems: 'flex-start' }}>
      <Bubble
        testID="chief-reply"
        side="reply"
        joinsPrev={props.row().joinsPrev}
        joinsNext={props.row().joinsNext}
      >
        <Markdown text={robotText(item())} />
      </Bubble>
      <If when={props.row().started.length > 0}>
        <StartedTasks ids={props.row().started} />
      </If>
    </View>
  );
}

function TaskCardRow(props: { row: () => DisplayRow }) {
  const item = () => props.row().item as Extract<DisplayRow['item'], { kind: 'task-card' }>;
  return (
    <View style={{ alignItems: 'flex-start' }}>
      <TaskChip todoId={item().todoId} label={item().title ?? item().todoId} />
    </View>
  );
}

const liveText = computed(() => {
  liveTick();
  const thread = activeThread();
  if (thread === null) return '';
  if (liveTextStore.preSteerUserIds(thread.id).size > 0) return '';
  return liveTextStore.getVisible(thread.id, knownIds() as Set<string>);
});

function TypingPill(props: { label: string }) {
  return (
    <View
      testID="chief-typing"
      style={{
        alignSelf: 'flex-start',
        height: 36,
        paddingHorizontal: 16,
        borderRadius: 9999,
        backgroundColor: paint('secondary'),
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
      }}
    >
      <View
        style={{
          animationName: 'spin',
          animationDuration: 1600,
          animationIterationCount: 'infinite',
          animationTimingFunction: 'linear',
        }}
      >
        <Icon name="spiral" size={16} color={color('ink2')} />
      </View>
      <Text style={{ fontSize: 13, color: paint('textSecondary') }}>{props.label}</Text>
    </View>
  );
}

function StreamingRow(props: { row: () => DisplayRow }) {
  const item = () => props.row().item as Extract<DisplayRow['item'], { kind: 'streaming' }>;
  const text = () => (liveText() !== '' ? liveText() : (item().text ?? ''));
  const label = () => activityText() ?? t(item().label, item().labelVars as never);
  return (
    <View style={{ alignItems: 'flex-start', gap: 6 }}>
      <If when={text() !== ''} else={<TypingPill label={label()} />}>
        <Bubble testID="chief-streaming" side="reply" joinsPrev={false} joinsNext={false}>
          <Markdown text={text()} streaming />
        </Bubble>
      </If>
    </View>
  );
}

function QuietRow(props: { text: string; tone?: 'danger' }) {
  return (
    <Text
      style={{
        fontSize: 13,
        lineHeight: 20,
        color: props.tone === 'danger' ? color('danger') : color('ink3'),
        paddingHorizontal: 4,
      }}
    >
      {props.text}
    </Text>
  );
}

type Question = Extract<DisplayRow['item'], { kind: 'question' }>['questions'][number];

function QuestionRow(props: { row: () => DisplayRow }) {
  const item = () => props.row().item as Extract<DisplayRow['item'], { kind: 'question' }>;
  return (
    <View
      testID="chief-question"
      style={{
        alignSelf: 'stretch',
        borderRadius: radii.card,
        borderWidth: 1,
        borderColor: color('line'),
        backgroundColor: color('popover'),
        padding: 14,
        gap: 8,
      }}
    >
      <Each of={item().questions} key={(q: Question) => q.header}>
        {(q) => (
          <View style={{ gap: 6 }}>
            <Text style={{ fontSize: 14, fontWeight: '600', color: color('ink') }}>
              {q().question}
            </Text>
            <Each of={q().options} key={(o: Question['options'][number]) => o.label}>
              {(option, n) => (
                <View
                  style={{
                    minHeight: 40,
                    borderRadius: radii.control,
                    paddingHorizontal: 12,
                    flexDirection: 'row',
                    alignItems: 'center',
                    gap: 10,
                    backgroundColor: color('group'),
                  }}
                >
                  <Text style={{ fontSize: 12, color: color('ink3') }}>{String(n() + 1)}</Text>
                  <Text style={{ flex: 1, fontSize: 14, color: color('ink') }}>
                    {option().label}
                  </Text>
                  <If when={option().recommended === true}>
                    <Text style={{ fontSize: 11, color: color('ink3') }}>{t('推荐')}</Text>
                  </If>
                </View>
              )}
            </Each>
          </View>
        )}
      </Each>
      <If when={item().status !== 'pending'}>
        <Text style={{ fontSize: 12, color: color('ink3') }}>
          {item().status === 'answered' ? t('已回答') : t('已取消')}
        </Text>
      </If>
    </View>
  );
}

function rowText(item: DisplayRow['item']): string | null {
  switch (item.kind) {
    case 'note':
      return item.key !== undefined ? t(item.key, item.vars) : item.text;
    case 'error':
      return item.text;
    case 'stopped':
      return t('已停止');
    case 'compaction':
      return t('之前的对话已压缩');
    case 'handoff':
      return null;
    default:
      return null;
  }
}

export function TranscriptRow(props: { row: () => DisplayRow }) {
  const kind = () => props.row().item.kind;
  return (
    <View style={{ paddingTop: props.row().joinsPrev ? 2 : 10 }}>
      <If when={props.row().divider !== null}>
        <Divider at={props.row().divider ?? 0} />
      </If>
      <Each of={[kind()]} key={(k: string) => k}>
        {(k) => {
          switch (k()) {
            case 'user':
              return <UserRow row={props.row} />;
            case 'robot':
              return <RobotRow row={props.row} />;
            case 'task-card':
              return <TaskCardRow row={props.row} />;
            case 'streaming':
              return <StreamingRow row={props.row} />;
            case 'question':
              return <QuestionRow row={props.row} />;
            case 'error':
              return <QuietRow text={rowText(props.row().item) ?? ''} tone="danger" />;
            default:
              return <QuietRow text={rowText(props.row().item) ?? ''} />;
          }
        }}
      </Each>
    </View>
  );
}
