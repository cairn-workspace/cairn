import { probeTodo, r7, TEAM_ID } from './core.js';
import type { ChiefStreamItem, FixtureSet, TodoRecord } from './records.js';

const DELIVERY_PROJECT_ID = 'proj-cairn';

const BEFORE_SVG = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="380" viewBox="0 0 640 380"><rect width="640" height="380" fill="#f3efe7"/><rect x="28" y="20" width="584" height="36" fill="#ebe5d8" stroke="#cfc6b6"/><rect x="44" y="30" width="90" height="16" rx="8" fill="#1f1d1a"/><text x="64" y="42" font-family="system-ui,sans-serif" font-size="11" fill="#ffffff">待验收 (4)</text><rect x="142" y="30" width="84" height="16" rx="8" fill="#dfd8ca"/><rect x="234" y="30" width="84" height="16" rx="8" fill="#dfd8ca"/><rect x="28" y="68" width="584" height="284" fill="#ffffff" stroke="#c8bfb0" stroke-width="1.5"/><text x="48" y="96" font-family="system-ui,sans-serif" font-size="13" font-weight="600" fill="#23201b">改前：固定四态大卡片 + 卡片内重改框</text><rect x="48" y="112" width="544" height="84" fill="#f9f7f2" stroke="#dcd5c8"/><rect x="64" y="126" width="180" height="10" rx="5" fill="#c7bfb0"/><rect x="64" y="146" width="320" height="10" rx="5" fill="#dcd5c8"/><rect x="64" y="168" width="96" height="18" rx="9" fill="#e5dfd3"/><rect x="48" y="208" width="544" height="58" fill="#fdfbf7" stroke="#d5cec0"/><text x="64" y="234" font-family="system-ui,sans-serif" font-size="11" fill="#7c7366">第二套输入框：填写打回重改意见…</text><rect x="454" y="220" width="122" height="34" fill="#e8e2d6" stroke="#c8bfb0"/><rect x="48" y="280" width="544" height="52" fill="#f4f0e6" stroke="#d5cec0"/><rect x="446" y="292" width="130" height="28" rx="14" fill="#1f1d1a"/><text x="482" y="310" font-family="system-ui,sans-serif" font-size="11" fill="#ffffff">打回 / 确认</text></svg>',
)}`;

const AFTER_SVG = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(
  '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="380" viewBox="0 0 640 380"><rect width="640" height="380" fill="#f6f5f2"/><text x="36" y="38" font-family="system-ui,sans-serif" font-size="12" fill="#6f6b63">UI 交付流重做 · cairn · 14:34</text><line x1="210" y1="34" x2="604" y2="34" stroke="#dfddd6" stroke-width="1"/><rect x="36" y="54" width="568" height="44" rx="12" fill="#ffffff" stroke="#e4e2dc"/><text x="52" y="80" font-family="system-ui,sans-serif" font-size="13" fill="#181715">移除外框卡片与第二输入框，只保留正文结论与按需媒介。</text><rect x="36" y="110" width="276" height="122" fill="#ebe9e2" stroke="#d8d5cc"/><rect x="328" y="110" width="276" height="122" fill="#ffffff" stroke="#d8d5cc"/><text x="52" y="136" font-family="system-ui,sans-serif" font-size="11" fill="#5b574f">改前截图</text><text x="344" y="136" font-family="system-ui,sans-serif" font-size="11" fill="#181715">改后实机画面</text><rect x="36" y="246" width="568" height="36" rx="8" fill="#eceae4"/><text x="52" y="268" font-family="system-ui,sans-serif" font-size="12" fill="#3a3732">重做 Coordinator 交付流 · 合并到 main</text><rect x="528" y="253" width="64" height="22" rx="11" fill="#ffffff" stroke="#d4d1c9"/><text x="548" y="268" font-family="system-ui,sans-serif" font-size="11" fill="#181715">合并</text><rect x="36" y="308" width="568" height="46" rx="23" fill="#ffffff" stroke="#d8d5cc"/><text x="56" y="335" font-family="system-ui,sans-serif" font-size="12" fill="#7c776e">通过主输入框直接回复或划线引用打回…</text></svg>',
)}`;

const PROTOTYPE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width,initial-scale=1" />
<title>单行合并回执与面板联动原型</title>
<style>
  :root { color-scheme: light dark; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
  body { margin: 0; padding: 20px; background: #f6f5f2; color: #191816; }
  @media (prefers-color-scheme: dark) {
    body { background: #141414; color: #f0efec; }
    .panel { background: #1c1c1c !important; border-color: #2c2c2c !important; }
    .receipt { background: #232323 !important; }
    button.pill { background: #2b2b2b !important; color: #f0efec !important; border-color: #3a3a3a !important; }
  }
  .wrap { max-width: 720px; margin: 0 auto; display: grid; gap: 14px; }
  .panel { background: #ffffff; border: 1px solid #e2dfd8; padding: 14px 16px; }
  .tabs { display: flex; gap: 8px; flex-wrap: wrap; margin-bottom: 12px; }
  button.pill { border: 1px solid #d7d3ca; background: #f3f1ec; color: #191816; padding: 6px 12px; cursor: pointer; font-size: 13px; }
  button.pill[aria-pressed="true"] { font-weight: 600; outline: 2px solid #7c776e; }
  .receipt { display: flex; align-items: center; justify-content: space-between; gap: 10px; background: #eeece6; padding: 8px 12px; font-size: 13px; }
  .sha { font-family: ui-monospace, SFMono-Regular, monospace; opacity: 0.78; }
</style>
</head>
<body>
  <div class="wrap">
    <div class="panel">
      <strong>Option A · 对话内单行合并回执实时状态演进</strong>
      <p style="font-size:13px;opacity:.75;margin:6px 0 12px">点击不同阶段验证单行布局在不同交付状态下的信息密度与退让规则：</p>
      <div class="tabs">
        <button type="button" class="pill" data-state="ready" aria-pressed="true">待合并</button>
        <button type="button" class="pill" data-state="shipping" aria-pressed="false">正在合并</button>
        <button type="button" class="pill" data-state="shipped" aria-pressed="false">已合入 main</button>
        <button type="button" class="pill" data-state="pr" aria-pressed="false">PR 回退</button>
        <button type="button" class="pill" data-state="failed" aria-pressed="false">冲突失败</button>
      </div>
      <div class="receipt" id="demo-receipt">
        <span id="demo-text">重做 Coordinator 交付消息流 · 合并到 main</span>
        <button type="button" class="pill" id="demo-btn">合并</button>
      </div>
      <p id="demo-reason" style="font-size:12px;color:#b44137;margin:8px 0 0;display:none"></p>
    </div>
  </div>
  <script>
    const copy = {
      ready: { text: '重做 Coordinator 交付消息流 · 合并到 main', btn: '合并', reason: '' },
      shipping: { text: '重做 Coordinator 交付消息流 · 正在合并到 main', btn: '正在合并', reason: '' },
      shipped: { text: '重做 Coordinator 交付消息流 · 已合入 main · 8d41c0e', btn: '', reason: '' },
      pr: { text: '重做 Coordinator 交付消息流 · 已创建 PR #418', btn: '', reason: 'main 开启了分支保护，已推送任务分支并创建 PR。' },
      failed: { text: '重做 Coordinator 交付消息流 · 未能合并到 main', btn: '重试', reason: 'rebase conflict in apps/web/src/board/home-c.tsx' },
    };
    const buttons = document.querySelectorAll('.tabs .pill');
    const textEl = document.getElementById('demo-text');
    const btnEl = document.getElementById('demo-btn');
    const reasonEl = document.getElementById('demo-reason');
    function select(state) {
      for (const b of buttons) b.setAttribute('aria-pressed', String(b.dataset.state === state));
      const item = copy[state];
      textEl.textContent = item.text;
      if (item.btn) {
        btnEl.style.display = 'inline-block';
        btnEl.textContent = item.btn;
      } else {
        btnEl.style.display = 'none';
      }
      if (item.reason) {
        reasonEl.style.display = 'block';
        reasonEl.textContent = item.reason;
      } else {
        reasonEl.style.display = 'none';
      }
    }
    for (const b of buttons) b.addEventListener('click', () => select(b.dataset.state));
    btnEl.addEventListener('click', () => {
      select('shipping');
      setTimeout(() => select('shipped'), 350);
    });
  </script>
</body>
</html>`;

const CHECKLIST_MD = [
  '# 交付改版验收清单',
  '',
  '- [x] 对话流去卡片外框，仅正文 + 按需独立媒介',
  '- [x] 非代码结论与调研表格不挂合并按钮',
  '- [x] 失败任务保留原生警示行隔离',
  '- [x] 主输入框与划线引用承担全部打回与修正',
].join('\n');

const MULTI_FILE_DIFF = [
  '```diff',
  '--- a/apps/web/src/chief/chief-delivery.ts',
  '+++ b/apps/web/src/chief/chief-delivery.ts',
  '@@ -128,8 +128,9 @@ export function buildDeliveryBindings(',
  '   const todoById = new Map(todos.map((todo) => [todo.id, todo]));',
  '+  const rowCache = new Map<string, MessageDeliveryBinding>();',
  '   for (const { item } of rows) {',
  '     if (item.kind !== "robot") continue;',
  '-    const refs = referencedTodoIdsOfRobot(item, todos);',
  '+    const refs = item.id ? cachedRefs(item, todoById) : referencedTodoIdsOfRobot(item, todos);',
  '     if (refs.length === 0) continue;',
  '   }',
  '--- a/apps/web/src/oar/virtuoso-stream.tsx',
  '+++ b/apps/web/src/oar/virtuoso-stream.tsx',
  '@@ -64,5 +64,6 @@ export function VirtuosoStream(',
  '-  const computeKey = (index: number) => String(keys[index]);',
  '+  const computeKey = (index: number) => keys[index] ?? index;',
  '   return <Virtuoso computeItemKey={computeKey} />;',
  '```',
].join('\n');

const SINGLE_FILE_DIFF = [
  '```diff',
  '--- a/apps/web/src/board/home-c.tsx',
  '+++ b/apps/web/src/board/home-c.tsx',
  '@@ -1034,3 +1034,4 @@ export const HomeC = memo(function HomeC(',
  '+  const jumpToDeliveryMessage = useCallback((messageId: string) => {',
  '+    setSearchParams((prev) => withMessageParam(prev, messageId));',
  '+  }, [setSearchParams]);',
  '```',
].join('\n');

function labTodo(
  id: string,
  seqNum: number,
  title: string,
  phase: TodoRecord['phase'],
  phaseAt: number,
  overrides: Partial<TodoRecord> = {},
): TodoRecord {
  const base = probeTodo(phase, phaseAt);
  return {
    ...base,
    id,
    teamId: TEAM_ID,
    projectId: DELIVERY_PROJECT_ID,
    seqNum,
    title,
    spec: title,
    archivedAt: null,
    latestBuildId: `oar-${id}`,
    hasChanges: false,
    output: 'info',
    section: phase === 'failed' ? 'failed' : phase === 'done' ? 'resolved' : 'working',
    ...overrides,
  };
}

const TODOS: TodoRecord[] = [
  labTodo('t-del-conclusion', 501, '排查 iOS PWA 输入栏偶发遮挡', 'done', r7(14, 28), {
    output: 'info',
    hasChanges: false,
  }),
  labTodo('t-del-research', 502, '对比三套本地路由持久化方案', 'done', r7(14, 31), {
    output: 'info',
    hasChanges: false,
  }),
  labTodo('t-del-ui', 503, '重做 Coordinator 交付流与无框对比图', 'done', r7(14, 34), {
    output: 'code',
    hasChanges: true,
    ship: null,
  }),
  labTodo('t-del-perf', 504, '优化长对话切项与 Diff 按需折叠', 'done', r7(14, 36), {
    output: 'code',
    hasChanges: true,
    ship: null,
  }),
  labTodo('t-del-proto', 505, '交付单行回执与详情面板联动原型', 'done', r7(14, 37), {
    output: 'info',
    hasChanges: false,
  }),
  labTodo('t-del-shipped', 506, '补齐交付块回归单测与设计尺度校验', 'done', r7(14, 37), {
    output: 'code',
    hasChanges: true,
    ship: {
      state: 'shipped',
      target: 'main',
      headSha: 'a4f92c1e8b304d7c12a0f98c3e1240a7b1123c90',
      at: r7(14, 37),
    },
  }),
  labTodo('t-del-pr', 508, '保护分支场景自动创建 PR 回退链路', 'done', r7(14, 38), {
    output: 'code',
    hasChanges: true,
    ship: {
      state: 'shipped',
      target: 'main',
      prUrl: 'https://github.com/cairn/cairn/pull/418',
      reason: 'main 开启了分支保护，已推送任务分支并创建 PR。',
      at: r7(14, 38),
    },
  }),
  labTodo('t-del-mixed', 507, '联动右侧详情面板待合并总览', 'done', r7(14, 39), {
    output: 'code',
    hasChanges: true,
    ship: {
      state: 'failed',
      target: 'main',
      reason: 'rebase conflict in apps/web/src/board/home-c.tsx',
      at: r7(14, 39),
    },
  }),
  labTodo('t-del-fail', 509, '同步移动端 Playwright 视口基线', 'failed', r7(14, 40), {
    output: 'code',
    hasChanges: false,
  }),
  labTodo('t-del-active', 510, '复测真实暗色模式对比度与焦点环', 'building', r7(14, 41), {
    output: 'code',
    hasChanges: false,
  }),
];

const STREAM: ChiefStreamItem[] = [
  {
    kind: 'user',
    id: 'u-del-1',
    text: '把这批并发任务的定位、调研、视觉对比、性能压测、原型和面板联动全部收敛进主对话流里。',
    createdAt: r7(14, 24),
  },
  {
    kind: 'task-card',
    id: 'tc-del-ui',
    todoId: 't-del-ui',
    projectId: DELIVERY_PROJECT_ID,
    seq: 503,
    title: '重做 Coordinator 交付流与无框对比图',
  },
  {
    kind: 'task-card',
    id: 'tc-del-perf',
    todoId: 't-del-perf',
    projectId: DELIVERY_PROJECT_ID,
    seq: 504,
    title: '优化长对话切项与 Diff 按需折叠',
  },
  {
    kind: 'task-card',
    id: 'tc-del-mixed',
    todoId: 't-del-mixed',
    projectId: DELIVERY_PROJECT_ID,
    seq: 507,
    title: '联动右侧详情面板待合并总览',
  },
  {
    kind: 'robot',
    id: 'm-del-dispatch',
    markdown:
      '已同步派出并发任务推进：交付流去框改版、渲染性能优化、交互原型与详情总览联动，各线完成后按实际产出就地汇报。',
    seconds: '1',
    createdAt: r7(14, 25),
    machineIds: ['m-mac-mini'],
  },
  {
    kind: 'robot',
    id: 'm-del-conclusion',
    markdown:
      '根因已定位：Safari 在软键盘收起时不会触发 `visualViewport` 的末帧高度复位，导致底部输入框偶发保留 14px 底部留白。该任务未改业务代码，只需在后续布局重构中保持安全区计算在单处收敛即可。',
    seconds: '3',
    createdAt: r7(14, 28),
    machineIds: ['m-mac-mini'],
    report: { todoId: 't-del-conclusion', buildId: 'oar-t-del-conclusion' },
  },
  {
    kind: 'robot',
    id: 'm-del-research',
    markdown: [
      '三套面板与路由状态持久化方案对比完成（建议沿用 URL SearchParams + 内存 Store 双写）：',
      '',
      '| 方案 | 切项延迟 | 多标签一致性 | 实现复杂度 |',
      '| --- | --- | --- | --- |',
      '| URL Params + Store | 4 ms | 原生同步 | 低 |',
      '| 仅 IndexedDB | 19 ms | 需跨页广播 | 高 |',
      '| 服务端会话偏好 | 85 ms | 跨端一致 | 中 |',
    ].join('\n'),
    seconds: '4',
    createdAt: r7(14, 31),
    machineIds: ['m-mac-mini'],
    report: { todoId: 't-del-research', buildId: 'oar-t-del-research' },
  },
  {
    kind: 'robot',
    id: 'm-del-ui',
    markdown: [
      'Coordinator 交付区已去掉固定四态卡片外框、顶部药丸筛选条和卡片内第二套打回输入框，改回正文 + 无框媒介自由组合流。这项改动已通过验证，需要现在合并吗？',
      '',
      '![改前：固定四态大卡片](attachment:t-delivery/att-ui-before.png) ![改后：原生自由组合流](attachment:t-delivery/att-ui-after.png)',
    ].join('\n'),
    seconds: '6',
    createdAt: r7(14, 34),
    machineIds: ['m-mac-mini'],
    report: { todoId: 't-del-ui', buildId: 'oar-t-del-ui' },
  },
  {
    kind: 'robot',
    id: 'm-del-perf-intro',
    markdown: '性能优化线测完前后对比：按消息键复用交付索引缓存后，首屏与切项延迟显著下降：',
    seconds: '2',
    createdAt: r7(14, 35),
    machineIds: ['m-mac-mini'],
  },
  {
    kind: 'chat-block',
    id: 'm-del-perf-chart',
    tool: 'chart',
    state: 'ready',
    block: {
      block: 'chart',
      chart: {
        type: 'bar',
        title: '交付流关键交互 p95 耗时，改前与改后',
        unit: '毫秒',
        categories: ['首屏渲染', '虚拟滚动', '切项目切换'],
        series: [
          { name: '改前', values: [310, 48, 420], role: 'before' },
          { name: '改后', values: [145, 16, 175], role: 'after' },
        ],
        summary: '三项指标平均下降 58%，滑动帧耗时控制在 16 ms 以内。',
      },
      fallbackMarkdown: '',
    },
  },
  {
    kind: 'robot',
    id: 'm-del-perf',
    markdown: [
      '具体代码改动横跨两个文件，默认折叠收纳，点击标题行即可就地展开核对。',
      '',
      MULTI_FILE_DIFF,
    ].join('\n'),
    seconds: '5',
    createdAt: r7(14, 36),
    machineIds: ['m-mac-mini'],
    report: { todoId: 't-del-perf', buildId: 'oar-t-del-perf' },
  },
  {
    kind: 'robot',
    id: 'm-del-proto',
    markdown: [
      '合并状态演进的可交互 HTML 原型已生成，点下方轻量入口直接在右侧面板预览互动，未污染正文流：',
      '',
      '[单行合并回执与面板联动](attachment:t-delivery/att-proto.html)',
    ].join('\n'),
    seconds: '3',
    createdAt: r7(14, 37),
    machineIds: ['m-mac-mini'],
    report: { todoId: 't-del-proto', buildId: 'oar-t-del-proto' },
  },
  {
    kind: 'robot',
    id: 'm-del-shipped',
    markdown: '已完成全部单测、设计尺度门禁与多端视口断言，并已合入目标分支。',
    seconds: '2',
    createdAt: r7(14, 37),
    machineIds: ['m-mac-mini'],
    report: { todoId: 't-del-shipped', buildId: 'oar-t-del-shipped' },
  },
  {
    kind: 'robot',
    id: 'm-del-pr',
    markdown: '目标分支开启保护检查时已自动推送分支并创建 Pull Request，回执保留直达链接。',
    seconds: '2',
    createdAt: r7(14, 38),
    machineIds: ['m-mac-mini'],
    report: { todoId: 't-del-pr', buildId: 'oar-t-del-pr' },
  },
  {
    kind: 'robot',
    id: 'm-del-mixed',
    markdown: [
      '右侧「详情 → 待合并」与底部跳转已完成联动，附验收文档与核心跳链改动。',
      '',
      '![验收与联动说明.md](attachment:t-delivery/att-checklist.md)',
      '',
      SINGLE_FILE_DIFF,
    ].join('\n'),
    seconds: '5',
    createdAt: r7(14, 39),
    machineIds: ['m-mac-mini'],
    report: { todoId: 't-del-mixed', buildId: 'oar-t-del-mixed' },
  },
  {
    kind: 'task-failure',
    id: 'm-del-fail',
    todoId: 't-del-fail',
    title: '同步移动端 Playwright 视口基线',
    summary: 'Chromium 下载超时（连接镜像源失败）',
    detail:
      'Error: page.goto net::ERR_CONNECTION_TIMED_OUT while fetching revision 1148 on tw-dev.local',
    runId: 'run-del-fail',
    createdAt: r7(14, 40),
  },
  {
    kind: 'robot',
    id: 'm-del-summary',
    markdown:
      '上面三项代码改动直接在气泡内点击「合并到 main」即可；如果想微调任何设计细节或让我重改，直接在底部主输入框告诉我，或选中正文任意段落划线引用打回。',
    seconds: '2',
    createdAt: r7(14, 41),
    machineIds: ['m-mac-mini'],
  },
];

export const chiefDeliveryLab: FixtureSet = {
  todos: TODOS,
  now: r7(14, 42),
  project: {
    name: 'cairn',
    repoName: 'cairn/cairn',
    hosted: true,
    repoKind: 'github',
    defaultBranch: 'main',
    description: 'Personal agent desktop environment',
  },
  projectNames: {
    [DELIVERY_PROJECT_ID]: 'cairn',
  },
  attachments: {
    'att-ui-before': { src: BEFORE_SVG },
    'att-ui-after': { src: AFTER_SVG },
    'att-proto': { text: PROTOTYPE_HTML },
    'att-checklist': { text: CHECKLIST_MD },
  },
  chief: {
    bound: true,
    modelSlot: 'antigravity/gemini-pro-orchestrator-neon',
    threadTitle: 'cairn · 交付改版实验台',
    threadId: 'chief-delivery-lab',
    stream: STREAM,
  },
};
