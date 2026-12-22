import '@/styles/fonts.css';
import '@/styles/motion.css';
import '@/styles/app.css';
import './surface.css';
import React, { useRef, useLayoutEffect } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter } from 'react-router';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { MessageBubble } from '@/components/chat/message-bubble';
import { Message, MessageContent } from '@/components/ui/message';
import { LiveRow } from '@/components/chat/live-row';
import { TaskRow } from '@/components/thread/task-row';
import { StatusGlyph } from '@/components/status-glyph';
import { BrandGlyph } from '@/components/brand-glyph';
import { ThreadLink, TodoGlanceContext, taskStatusInk } from './bridge';
import { Trace, TraceLine, TraceTitle } from '@/components/ui/trace';
import { TooltipProvider } from '@/components/ui/tooltip';
import { Button } from '@/components/ui/button';
import { useListFlip, useTypingToReplyMorph } from '@/components/continuity-motion';
import {
  Check,
  GitBranch,
  ArrowRight,
  FileCode2,
  RotateCcw,
  ChevronRight,
  ChevronLeft,
  FileText,
  Monitor,
  Pause,
} from 'lucide-react';

const host = window.frameElement;
const root = createRoot(document.getElementById('root'));
const queryClient = new QueryClient({
  defaultOptions: { queries: { enabled: false, retry: false } },
});
const names = ['Pi', 'Devin', 'Claude Code', 'Antigravity', 'Codex', 'OpenCode'];
const symbols = names.map((name) =>
  parent.document.querySelector('#catalog [data-name="' + name + '"] use').getAttribute('href'),
);
const defs = document.getElementById('symbols');
for (const id of symbols) defs.append(parent.document.querySelector(id).cloneNode(true));
const send = (action, value) =>
  host.dispatchEvent(new CustomEvent('intent', { detail: { action, value } }));
window.inspectTask = (id) => send('task', Number(id.split('-')[1]));
const l = (en, zh) => (document.documentElement.lang === 'en' ? en : zh);
function Icon({ id }) {
  return (
    <svg className="agent" aria-hidden="true">
      <use href={symbols[id]} />
    </svg>
  );
}
function Name({ id }) {
  return (
    <span className="person">
      <Icon id={id} />
      {names[id]}
    </span>
  );
}
function Bubble({ owner = false, typing = false, children, anchor = undefined }) {
  const ref = useTypingToReplyMorph(typing ? 'typing' : owner ? 'other' : 'reply');
  return (
    <div ref={ref} className="line" data-flip-id={anchor}>
      <Message align={owner ? 'end' : 'start'}>
        <MessageContent className="w-fit max-w-[85%]">
          {typing ? (
            <LiveRow variant="chief" label="处理中…" />
          ) : (
            <MessageBubble side={owner ? 'owner' : 'coordinator'}>{children}</MessageBubble>
          )}
        </MessageContent>
      </Message>
    </div>
  );
}
function taskNames() {
  return [
    l('Offline drafts', '离线草稿'),
    l('Train booking', '火车票邮件'),
    l('Last CI run', '昨晚的 CI'),
  ];
}
function statuses(s) {
  return [
    s.stage === 5
      ? l('Ready for review', '待检查')
      : s.stage === 3
        ? l('Limit reached', '保留进度')
        : s.stage >= 2
          ? s.count + ' / 6'
          : l('Editing', '编写中'),
    s.train ? '09:10' : l('Searching', '查找中'),
    s.ci ? l('Passed', '通过') : l('Checking', '查询中'),
  ];
}
function Drawer({ s }) {
  const ref = useRef(null);
  const labels = taskNames(),
    states = statuses(s);
  const order = [0, 1, 2].filter((i) => i < s.tasks);
  const done = (i) => [s.stage === 5, s.train, s.ci][i];
  const subs = s.stage >= 2 && s.stage < 5;
  useListFlip(ref, [s.tasks, s.stage, s.train, s.ci, s.take].join('-'));
  return (
    <aside className="sheet">
      <div className="toolbar">
        <span className="selected">{l('Details', '详情')}</span>
        <span className="machine">
          <Monitor size={14} /> Mac mini
        </span>
      </div>
      <div className="drawer-body" ref={ref}>
        {[false, true].map((finished) => {
          const rows = order.filter((i) => done(i) === finished);
          if (!rows.length) return null;
          return (
            <React.Fragment key={String(finished)}>
              <div data-flip-id={'label' + finished} className="label">
                {finished ? l('Completed', '已完成') : l('In progress', '进行中')}
                <span>{rows.length}</span>
              </div>
              {rows.map((i) => (
                <div data-flip-id={'task' + i} key={i}>
                  <TaskRow
                    title={labels[i]}
                    glyph={done(i) ? 'done' : 'working'}
                    waiting={false}
                    age=""
                    where={null}
                    word={states[i]}
                    what={names[[2, 0, 1][i]] + ' · ' + states[i]}
                    showWhat
                    onOpen={() => send('task', i)}
                    open={s.task === i}
                  />
                  {i === 0 && subs && (
                    <div className="workers">
                      {[
                        [3, l('Sync path', '梳理同步')],
                        [4, s.stage >= 3 ? l('Limit · 4/6', '限额 · 4/6') : l('Testing', '测试中')],
                        [
                          s.stage === 4 ? s.take : 5,
                          s.stage === 4 ? s.count - 4 + ' / 2' : l('Review', '审查'),
                        ],
                      ].map(([id, state], j) => (
                        <div key={j}>
                          <Name id={id} />
                          <span>{state}</span>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              ))}
            </React.Fragment>
          );
        })}
      </div>
    </aside>
  );
}
function Diff({ n }) {
  const changes = [
    '  async function save(draft) {',
    '−   await push(draft)',
    '+   await store.put(draft)',
    '+   if (online) await sync(draft.id)',
    '  }',
  ];
  return (
    <div className="patch">
      <div className="file">
        <FileCode2 size={15} />
        draft.ts <span>+2 −1</span>
      </div>
      <pre>
        {changes.slice(0, n).map((line, i) => (
          <div key={line} className={i === 1 ? 'del' : i === 2 || i === 3 ? 'add' : ''}>
            <span>{28 + i}</span>
            {line}
          </div>
        ))}
      </pre>
    </div>
  );
}
function Checks({ s }) {
  const tests = l(
    ['Save offline', 'Restore drafts', 'Offline edits', 'Reconnect', 'Sync once', 'Safe retries'],
    ['离线保存', '重启恢复', '离线编辑', '重新连接', '只同步一次', '重试不重复'],
  );
  return (
    <div className="checksBox">
      <div className="testHead">
        <Name id={4} />
        {s.stage >= 4 && (
          <>
            <ArrowRight className="pass" size={17} />
            <Name id={s.take} />
          </>
        )}
        {s.stage === 3 && <span className="quota">{l('Limit reached', '额度用完')}</span>}
        <strong key={s.count}>{s.count} / 6</strong>
      </div>
      <div className="testGrid">
        {tests.map((name, i) => (
          <div
            key={i}
            className={i < s.count ? 'ok' : i === s.count && s.stage !== 3 ? 'busy' : 'pending'}
          >
            {i < s.count ? <Check size={14} /> : <i />}
            {name}
          </div>
        ))}
      </div>
    </div>
  );
}
function Choices({ s }) {
  const review = s.variant === 'a';
  const options = review ? [0, 1, 3] : [5, 0, 1];
  const probes = l(
    ['Two devices', 'Restart', 'Switch accounts'],
    ['双端冲突', '断电重启', '切换账号'],
  );
  return (
    <div className="choose" data-ready={s.stage === 5}>
      <div className="question">
        {review
          ? l('Ask another agent to check an edge case.', '换个助手复查，你想试哪种情况？')
          : l('Who should finish the last two checks?', '最后两项测试，你想交给谁？')}
      </div>
      <div className="picks">
        {options.map((id, i) => (
          <Button
            key={id}
            variant="outline"
            title={review ? names[id] + ' · ' + probes[i] : undefined}
            aria-pressed={review ? s.review === id : s.manual && s.take === id}
            onClick={() => send(review ? 'review' : 'take', id)}
          >
            {review ? (
              <>
                <Icon id={id} />
                <span className="probe">{probes[i]}</span>
                <span className="expert">{names[id]}</span>
              </>
            ) : (
              <Name id={id} />
            )}
            <ChevronRight size={13} className="arrow size-3" />
          </Button>
        ))}
      </div>
    </div>
  );
}
function Outcome({ s }) {
  const notes = {
    0: l(
      'Edit on two devices. A late sync can overwrite a newer draft. Compare revisions first.',
      '两台设备同时编辑，晚到的同步可能覆盖新版。写入前应比较版本号。',
    ),
    1: l(
      'Close the app before reconnecting. Restart it and check the pending upload queue.',
      '断网时关掉应用再重启，检查待上传队列是否还在。',
    ),
    3: l(
      'Switch accounts offline. Store pending drafts under the account that created them.',
      '离线时切换账号，旧草稿可能传错位置。待同步队列要按账号隔离。',
    ),
  };
  return (
    <div className="opinion" aria-live="polite">
      <div className="byline">
        <Name id={s.review} />
        {l('Review · draft.ts', '复查 · draft.ts')}
      </div>
      <Bubble typing={s.busy}>{notes[s.review]}</Bubble>
    </div>
  );
}
function Inspect({ s }) {
  const info = [
    null,
    l('Confirmation email · 09:10 departure, first class.', '预订邮件显示，09:10 发车，一等座。'),
    l('The last build and integration tests passed.', '昨晚的构建和集成测试均已通过。'),
  ];
  return (
    <div className="inspect">
      <div className="file">
        <Button variant="ghost" onClick={() => send('back')}>
          <ChevronLeft size={15} />
          {l('Back', '返回')}
        </Button>
        {taskNames()[s.task]}
      </div>
      <Name id={[2, 0, 1][s.task]} />
      {s.task === 0 ? (
        <>
          {s.lines ? <Diff n={s.lines} /> : l('Reading draft.ts…', '正在读取 draft.ts…')}
          {s.stage >= 2 && <Checks s={s} />}
        </>
      ) : (
        <Bubble typing={!(s.task === 1 ? s.train : s.ci)}>{info[s.task]}</Bubble>
      )}
    </div>
  );
}
function InlineTasks({ todoIds }) {
  const glances = React.useContext(TodoGlanceContext);
  if (!todoIds.length) return null;
  return (
    <div className="mb-1.5 flex flex-wrap items-center gap-1.5">
      {todoIds.map((todoId) => {
        const glance = glances?.get(todoId);
        if (!glance) return null;
        const working = glance.phase === 'building';
        return (
          <ThreadLink
            key={todoId}
            todoId={todoId}
            data-slot="task-mention"
            data-phase={glance.phase}
            className="inline-flex max-w-[min(24em,calc(100%-8px))] cursor-pointer items-center gap-1 rounded-(--radius-tile) bg-group px-1.5 py-px font-sans text-ui font-medium text-foreground no-underline transition-colors duration-(--dur-fast) hover:bg-(--menu-hover)"
          >
            <StatusGlyph
              kind={working ? 'working' : 'done'}
              className={
                'size-3.5 shrink-0 ' + (working ? 'text-tint-working-ink' : 'text-tint-quiet-ink')
              }
            />
            <span className="min-w-0 truncate">{glance.title}</span>
            {working && (
              <span className={'shrink-0 text-caption font-normal ' + taskStatusInk(glance.phase)}>
                {l('Running', '运行中')}
              </span>
            )}
          </ThreadLink>
        );
      })}
    </div>
  );
}
function Story({ s }) {
  const titles = taskNames();
  const ids = titles.map((_, i) => s.cycle + '-' + i);
  const glances = new Map(
    ids.map((id, i) => [
      id,
      {
        title: titles[i],
        phase: [s.stage === 5, s.train, s.ci][i] ? 'done' : 'building',
        projectId: i === 0 ? 'drafts' : null,
      },
    ]),
  );
  const ref = useRef(null);
  useListFlip(ref, [s.tasks, s.stage, s.train, s.ci, Boolean(s.lines), s.review, s.busy].join('-'));
  useLayoutEffect(() => {
    const box = ref.current;
    if (!box || s.reading) return;
    const target = box.scrollHeight - box.clientHeight;
    if (target > 0) box.scrollTo({ top: target, behavior: s.static ? 'instant' : 'smooth' });
  }, [s.stage, s.lines, s.tasks, s.review, s.busy, s.reading, s.task]);
  const active = s.review != null;
  const late = s.stage >= 2;
  return (
    <div className="desktop">
      <section className="sheet conversation">
        <div className="toolbar">
          <BrandGlyph width={17} height={17} busy={!s.static && s.stage < 5} />
          Coordinator{' '}
          <span className="machine">
            <GitBranch size={14} />
            feat/offline-drafts
          </span>
          {s.manual && (
            <Button className="restart" variant="ghost" onClick={() => send('reset')}>
              <RotateCcw size={15} />
              {l('Reset', '还原')}
            </Button>
          )}
          {!s.manual && !s.reduced && (
            <Button
              variant="ghost"
              size="icon"
              className="motion"
              aria-label={s.static ? l('Resume motion', '恢复动效') : l('Pause motion', '暂停动效')}
              onClick={() => send('pause')}
            >
              {s.static ? <span>{l('Resume', '继续')}</span> : <Pause className="size-3.5" />}
            </Button>
          )}
        </div>
        {s.task != null ? (
          <Inspect s={s} />
        ) : (
          <div className="stream" ref={ref}>
            <div className="flow">
              <Bubble owner anchor="owner">
                {l(
                  'Build offline drafts, check CI and find my train time.',
                  '做一下离线草稿，查查昨晚的 CI，再看下火车几点开。',
                )}
              </Bubble>
              <div className="dispatch" data-flip-id="branch">
                <TodoGlanceContext.Provider value={glances}>
                  <InlineTasks todoIds={ids.slice(0, s.tasks)} />
                </TodoGlanceContext.Provider>
                <Bubble typing={!s.train}>
                  {s.ci
                    ? l('09:10 departure. CI passed.', '火车 09:10 开，昨晚的 CI 已通过。')
                    : l('Your train leaves at 09:10.', '火车 09:10 开。')}
                </Bubble>
              </div>
              {!active && s.stage >= 1 && (
                <div className="work" data-flip-id="edit">
                  <Trace>
                    <TraceLine status={s.stage < 5 ? 'running' : undefined}>
                      <Icon id={2} />
                      <TraceTitle>
                        {s.stage === 5
                          ? l('Claude Code · Ready for review', 'Claude Code · 等你检查')
                          : s.stage === 1
                            ? l('Claude Code · Editing draft.ts', 'Claude Code · 正在修改 draft.ts')
                            : s.stage === 2
                              ? l('Claude Code · Delegated checks', 'Claude Code · 已委派测试')
                              : s.stage === 3
                                ? l('Claude Code · Progress saved', 'Claude Code · 进度已保留')
                                : l(
                                    'Claude Code · Resuming on the same branch',
                                    'Claude Code · 沿用原分支',
                                  )}
                      </TraceTitle>
                    </TraceLine>
                  </Trace>
                  {!late ? <Diff n={s.lines} /> : <Checks s={s} />}
                  {s.stage === 5 && (
                    <Bubble>
                      {l(
                        'One sync after reconnecting. The branch is ready. Nothing merged.',
                        '重连只同步一次，等你检查后合并。',
                      )}
                    </Bubble>
                  )}
                </div>
              )}
              {active && <Outcome s={s} />}
            </div>
          </div>
        )}
        <Choices s={s} />
      </section>
      <Drawer s={s} />
    </div>
  );
}
function Setup({ s }) {
  const data = [
    [
      'AGENTS.md',
      l('Run sync tests before merging.', '合并前跑一次同步测试。'),
      '+ pnpm test sync',
    ],
    [
      'release-notes/SKILL.md',
      l('Save my release checklist as a skill.', '把发布检查表保存成技能。'),
      '+ group changes by feature',
    ],
    [
      'GitHub MCP',
      l('Only allow reading issues in Notes.', '只允许读取 Notes 的议题。'),
      '+ Notes / issues · read',
    ],
  ][s.tab];
  return (
    <div className="sample">
      <Bubble owner>{data[1]}</Bubble>
      <div className="patch">
        <div className="file">
          <FileText size={15} />
          {data[0]}
        </div>
        <pre>
          <div className="add">{data[2]}</div>
        </pre>
      </div>
      <div className="sync">
        {[2, 4, 5].map((id, i) => (
          <div key={id}>
            <Name id={id} />
            {i < s.sent ? <Check size={15} /> : <span>···</span>}
          </div>
        ))}
      </div>
      <div className="receipt">
        {s.sent === 3 ? (
          <>
            <Check size={15} />
            {l('Applied', '已应用')}
            <Button variant="link" onClick={() => send('undo')}>
              {l('Undo', '撤销')}
            </Button>
          </>
        ) : s.manual ? (
          <Button variant="link" onClick={() => send('apply')}>
            {l('Apply to agents', '应用到助手')}
          </Button>
        ) : (
          l('Sharing with agents…', '正在同步…')
        )}
      </div>
    </div>
  );
}
function Remote({ s }) {
  const messages =
    s.tab === 0
      ? [
          l('Did the draft tests pass?', '草稿测得怎么样？'),
          l('All six passed, including a reconnect.', '六项都通过了。重连后只同步了一次。'),
          l('Summarize the changes.', '总结一下改动。'),
          l(
            'Drafts save locally first. The branch is ready for review.',
            '草稿先保存在本机，联网后再同步。分支等你检查，尚未合并。',
          ),
        ]
      : [
          l('Check my ticket against the travel policy.', '帮我核对一下火车票和差旅规定。'),
          l(
            '09:10, first class. Your policy covers second class.',
            '09:10 发车。你订了一等座，差旅只报销二等座。',
          ),
          l('Draft a change request.', '帮我拟封改签邮件。'),
          l(
            'Draft saved. I’ll wait for your approval before sending.',
            '「请帮我把 09:10 的车票改为二等座。」已存草稿，等你确认后再发。',
          ),
        ];
  return (
    <div className="remote">
      <div className="toolbar">
        <BrandGlyph width={17} height={17} />
        Cairn<span className="machine">Mac mini</span>
      </div>
      {messages.map(
        (text, i) =>
          s.turn >= [0, 1, 3, 4][i] && (
            <Bubble
              key={i}
              owner={i % 2 === 0}
              typing={i % 2 === 1 && s.turn === (i === 1 ? 1 : 4)}
            >
              {text}
            </Bubble>
          ),
      )}
    </div>
  );
}
function BentoOrchestration() {
  return (
    <div className="bento-crop-root bento-orch">
      <div className="drawer-body">
        <TaskRow
          title={l('Offline drafts', '离线草稿')}
          glyph="working"
          waiting={false}
          age=""
          where={null}
          word="4 / 6"
          what={'Claude Code · 4 / 6'}
          showWhat
          onOpen={() => {}}
          open={false}
        />
        <div className="workers">
          <div className="shimmer-row d1">
            <Name id={2} />
            <span>{l('Sync path', '梳理同步')}</span>
          </div>
          <div className="shimmer-row d2">
            <Name id={4} />
            <span>{l('Tests · 4/6', '测试 · 4/6')}</span>
          </div>
          <div className="shimmer-row d3">
            <Name id={5} />
            <span>{l('Queued review', '等待审查')}</span>
          </div>
        </div>
      </div>
    </div>
  );
}
function BentoWorktree() {
  const sample = { count: 4, stage: 2, take: 5 };
  return (
    <div className="bento-crop-root bento-worktree">
      <Diff n={5} />
      <Checks s={sample} />
    </div>
  );
}
function BentoApproval({ s }) {
  const choice = s.choice ?? null;
  const notes = {
    approve: l('Approved · merge queued', '已批准 · 准备合入 main'),
    diff: l('Opened draft.ts (+2 −1)', '已展开 draft.ts (+2 −1)'),
    defer: l('Paused safely on branch', '已暂缓，改动保留在分支'),
  };
  return (
    <div className="bento-crop-root bento-approval">
      <Bubble>
        {l(
          'One sync after reconnect. All 6 checks passed (< 60 MB RAM). Merge to main?',
          '重连只同步一次，6 项测试全绿（内存 < 60 MB）。是否合入 main？',
        )}
      </Bubble>
      <div className="approval-picks">
        <Button
          size="sm"
          variant={choice === 'approve' ? 'default' : 'outline'}
          aria-pressed={choice === 'approve'}
          onClick={() => send('choice', 'approve')}
        >
          <Check size={13} />
          {l('Approve merge', '批准合并')}
        </Button>
        <Button
          size="sm"
          variant={choice === 'diff' ? 'default' : 'outline'}
          aria-pressed={choice === 'diff'}
          onClick={() => send('choice', 'diff')}
        >
          <FileCode2 size={13} />
          {l('View diff', '先看改动')}
        </Button>
        <Button
          size="sm"
          variant={choice === 'defer' ? 'default' : 'outline'}
          aria-pressed={choice === 'defer'}
          onClick={() => send('choice', 'defer')}
        >
          {l('Defer', '暂缓')}
        </Button>
      </div>
      {choice && <div className="approval-receipt">{notes[choice]}</div>}
    </div>
  );
}
function App({ s }) {
  return (
    <QueryClientProvider client={queryClient}>
      <MemoryRouter>
        <TooltipProvider>
          {s.kind === 'story' ? (
            <Story s={s} />
          ) : s.kind === 'setup' ? (
            <Setup s={s} key={s.tab} />
          ) : s.kind === 'remote' ? (
            <Remote s={s} key={s.tab} />
          ) : s.kind === 'bento-orchestration' ? (
            <BentoOrchestration />
          ) : s.kind === 'bento-worktree' ? (
            <BentoWorktree />
          ) : (
            <BentoApproval s={s} />
          )}
        </TooltipProvider>
      </MemoryRouter>
    </QueryClientProvider>
  );
}
window.presentState = (s) => {
  document.documentElement.classList.add('light');
  document.documentElement.classList.toggle('quiet', s.static);
  document.documentElement.lang = s.lang;
  root.render(<App s={s} />);
};
host.dispatchEvent(new Event('ready'));
