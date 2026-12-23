import type {
  ChangesContent,
  DocBlock,
  FixtureSet,
  TodoRecord,
  TranscriptItem,
} from '../src/types/records.js';
import {
  at,
  MACHINE_NAME,
  PROJECT_ID,
  probeTodo,
  projectContent,
  R3_BUILDER,
  r7,
  r8,
  TEAM_ID,
} from './core.js';
import { PROBE_BUILD_OPEN, PROBE_BUILD_RESULT, probeChanges } from './detail.js';

const r8n = (h: number, m: number) => at('2026-09-23', h, m);

const failed12: TodoRecord = {
  id: 'r8-12',
  teamId: TEAM_ID,
  projectId: PROJECT_ID,
  title: 'README 文档目录 + 新建 CHANGELOG.md + scripts/hello.js',
  spec: 'README 文档目录 + 新建 CHANGELOG.md + scripts/hello.js',
  phase: 'failed',
  phaseAt: r8(17, 38),
  seqNum: 12,
  orderIndex: 0,
  assignment: { agentId: R3_BUILDER.id },
  agent: R3_BUILDER,
  latestBuildId: 'r8-conv-12',
  oarSessionId: 'r8-conv-12',
  lastRunAt: r8(17, 38),
  hasChanges: true,
  hasPlan: false,
  buildHistory: [{ buildId: 'r8-conv-12', createdAt: r8(17, 38) }],
  sourceTodo: null,
  v: 3,
};

const review13: TodoRecord = {
  id: 'r8-13',
  teamId: TEAM_ID,
  projectId: PROJECT_ID,
  title: 'r8 session review probe',
  spec: 'r8 session review probe',
  phase: 'done',
  phaseAt: r8(22, 50),
  seqNum: 13,
  orderIndex: 0,
  assignment: { agentId: R3_BUILDER.id },
  agent: R3_BUILDER,
  latestBuildId: 'r8-conv-13',
  oarSessionId: 'r8-conv-13',
  lastRunAt: r8(22, 40),
  hasChanges: true,
  hasPlan: true,
  buildHistory: [{ buildId: 'r8-conv-13', createdAt: r8(22, 40) }],
  sourceTodo: null,
  v: 2,
};

const R8_TITLE = '在 README.md 末尾追加一行「r8 dynamic probe」';

function probe15(phase: TodoRecord['phase'], phaseAt: number): TodoRecord {
  return {
    id: 'r8-15',
    teamId: TEAM_ID,
    projectId: PROJECT_ID,
    title: R8_TITLE,
    spec: R8_TITLE,
    phase,
    phaseAt,
    seqNum: 15,
    orderIndex: 0,
    assignment: { agentId: R3_BUILDER.id },
    agent: R3_BUILDER,
    latestBuildId: 'r8-conv-15',
    oarSessionId: 'r8-conv-15',
    lastRunAt: r8(23, 40),
    hasChanges: phase === 'failed' || phase === 'done',
    hasPlan: phase !== 'todo',
    buildHistory: [
      { buildId: 'r8-conv-15', createdAt: r8(23, 40) },
      ...(phase === 'done' || phase === 'building'
        ? [{ buildId: 'r8-conv-15b', createdAt: r8n(0, 2) }]
        : []),
    ],
    sourceTodo: null,
    v: 4,
  };
}

const CHANGES_12: ChangesContent = {
  expanded: false,
  files: [
    { path: 'CHANGELOG.md', added: 9, hunks: [] },
    { path: 'README.md', added: 4, hunks: [] },
    { path: 'scripts/hello.js', added: 2, hunks: [] },
  ],
};

const CHANGES_15: ChangesContent = {
  expanded: false,
  files: [{ path: 'README.md', added: 1, hunks: [] }],
};

function transcript12(stamp: string): TranscriptItem[] {
  return [
    { kind: 'run', at: stamp, machine: MACHINE_NAME },
    { kind: 'chief' },
    { kind: 'user', text: '开始执行任务', seq: 12, title: failed12.title },
    {
      kind: 'robot',
      paragraphs: [
        {
          segments: [
            { text: '验证通过，输出为 ' },
            { text: 'hello', style: 'code' },
            { text: '。' },
          ],
        },
        { segments: [{ text: '三项改动均已完成：' }] },
        {
          bullet: true,
          segments: [
            { text: 'README.md', style: 'code' },
            { text: ': 新增「文档目录」章节，列出 ' },
            { text: 'CONTRIBUTING.md', style: 'code' },
            { text: ' 链接（该文件由 ' },
            { text: '#11', style: 'code' },
            { text: ' 负责，尚未合并，链接暂时指向不存在的文件属预期）。' },
          ],
        },
        {
          bullet: true,
          segments: [
            { text: 'CHANGELOG.md', style: 'code' },
            { text: ': 新建文件，写入初始条目。' },
          ],
        },
        {
          bullet: true,
          segments: [
            { text: 'scripts/hello.js', style: 'code' },
            { text: ': 新增脚本，' },
            { text: 'node scripts/hello.js', style: 'code' },
            { text: ' 运行打印 ' },
            { text: 'hello', style: 'code' },
            { text: '（已本地验证）。' },
          ],
        },
      ],
      footer: { seconds: 28 },
    },
    { kind: 'note', text: '{name} 发起了合并', vars: { name: 'Alice Chen' } },
    {
      kind: 'fail',
      label: '运行该任务的执行机已离线',
      body: '请将这台执行机重新上线。这一步不会改派到其他执行机。',
      raw: 'machine offline: dev-mac stopped heartbeating',
    },
  ];
}

function planDoc(w: string, withCommit: boolean, msg: string): DocBlock[] {
  const blocks: DocBlock[] = [
    { kind: 'head', segments: [{ text: 'Context' }] },
    {
      kind: 'para',
      segments: [
        { text: '仓库根目录的 ' },
        { text: 'README.md', style: 'link' },
        { text: ' 目前内容为逐行累积的"探针记录"（' },
        { text: 'r3 lifecycle probe', style: 'code' },
        { text: '、' },
        { text: 'r6 rebaseline probe', style: 'code' },
        { text: '、' },
        { text: 'r7 rebaseline probe', style: 'code' },
        {
          text: ' 等），每次任务在文件末尾新增一行文字，文件以换行符结尾。本次任务按同样的惯例，在文件末尾追加一行 ',
        },
        { text: w, style: 'code' },
        { text: '。' },
      ],
    },
    { kind: 'head', segments: [{ text: '改动' }] },
    {
      kind: 'bullet',
      segments: [
        { text: 'README.md', style: 'link' },
        { text: ': 在文件末尾追加新的一行 ' },
        { text: w, style: 'code' },
        { text: '，保持文件以换行符结尾（与现有各行格式一致），不修改任何已有内容。' },
      ],
    },
  ];
  if (withCommit) {
    blocks.push({
      kind: 'bullet',
      segments: [
        { text: '提交：改动完成后需创建一次 commit，遵循仓库历史惯例（如 ' },
        { text: 'docs(readme): append r7 rebaseline probe line', style: 'code' },
        { text: '），本次 commit message 使用 ' },
        { text: msg, style: 'code' },
        { text: '。' },
      ],
    });
  }
  blocks.push(
    { kind: 'head', segments: [{ text: '验证' }] },
    {
      kind: 'bullet',
      segments: [
        { text: '执行 ' },
        { text: 'cat README.md', style: 'code' },
        { text: ' 或 ' },
        { text: 'tail -1 README.md', style: 'code' },
        { text: '，确认最后一行为 ' },
        { text: w, style: 'code' },
        { text: '。' },
      ],
    },
    {
      kind: 'bullet',
      segments: [
        { text: '执行 ' },
        { text: 'git diff README.md', style: 'code' },
        { text: '，确认只新增了一行 ' },
        { text: `+${w}`, style: 'code' },
        { text: '，没有改动其他内容。' },
      ],
    },
  );
  return blocks;
}

const DYNAMIC = 'r8 dynamic probe';
const MANUAL = 'r8 probe manual-revision';
const MSG_DYNAMIC = 'docs(readme): append r8 dynamic probe line';
const MSG_MANUAL = 'docs(readme): append r8 probe manual-revision line';

const DOC_V1 = planDoc(DYNAMIC, false, MSG_DYNAMIC);
const DOC_V2 = planDoc(DYNAMIC, true, MSG_DYNAMIC);
const DOC_V3 = planDoc(MANUAL, true, MSG_MANUAL);

('Context 仓库根目录的 README.md 目前内容为逐行累积的"探针记录"（r3 lifecycle probe、r6 rebaseline probe、r7 rebaseline probe 等），每次任务在文件末尾新增一行文字，文件以换行符结尾。本次任务按同样的惯例，在文件末尾…');

const REVIEW_MESSAGE: TranscriptItem = {
  kind: 'robot',
  paragraphs: [
    { segments: [{ text: '看好还是坏，直接给结论：' }] },
    { segments: [{ text: 'Please address the points below before coding.' }] },
    {
      ordinal: 1,
      segments: [
        {
          text: '计划完全没有提到提交(commit)这一步。仓库历史显示每次追加探针行都伴随一次格式统一的 commit(如 ',
        },
        { text: 'docs(readme): append r7 rebaseline probe line', style: 'code' },
        {
          text: ')，但计划的"改动"和"验证"部分只字未提是否要创建对应的 commit、以及 commit message 应遵循什么格式。请在计划中补充：追加该行后是否需要提交，若需要，commit message 按照惯例应为类似 ',
        },
        { text: 'docs(readme): append r8 dynamic probe line', style: 'code' },
        { text: ' 的格式。(blocking)' },
      ],
    },
    {
      quote: true,
      segments: [
        { text: 'README.md', style: 'code' },
        { text: '：在文件末尾追加新的一行 ' },
        { text: DYNAMIC, style: 'code' },
        { text: '，保持文件以换行符结尾（与现有各行格式一致），不修改任何已有内容。' },
      ],
    },
    {
      segments: [
        {
          text: '除此之外，计划本身与现有文件内容、格式惯例(每行探针记录、文件以换行符结尾)完全吻合，没有其他问题。',
        },
      ],
    },
  ],
  footer: { seconds: 53 },
};

const ADJUST_V2_MESSAGE: TranscriptItem = {
  kind: 'robot',
  paragraphs: [
    {
      segments: [
        { text: '确认历史提交惯例后，补充 commit 相关说明到计划中。已按反馈补充：查看 ' },
        { text: 'git log --oneline -- README.md', style: 'code' },
        { text: ' 确认历史上每次追加探针行都有对应 commit（如 ' },
        { text: 'docs(readme): append r7 rebaseline probe line', style: 'code' },
        { text: '），在「改动」部分新增一条，明确本次需提交一次 commit，message 为 ' },
        { text: MSG_DYNAMIC, style: 'code' },
        { text: '。' },
      ],
    },
  ],
};

const ADJUST_V3_MESSAGE: TranscriptItem = {
  kind: 'robot',
  paragraphs: [
    {
      segments: [
        {
          text: '用户明确要求把追加行文案改为「r8 probe manual-revision」，需要同步更新计划中所有引用该文案的地方（Context、改动、验证），以保持一致；commit message 中的描述性文字也随之同步（因为它直接引用了追加内容，若不改会与实际内容不符），其余结构和逻辑不变。已按用户要求将追加行文案统一改为「r8 probe manual-revision」，同步更新了 Context、改动（含 commit message）和验证三处，其余结构不变。',
        },
      ],
    },
  ],
};

const REJECT_FEEDBACK = '请把追加行的文案改为「r8 probe manual-revision」，其余不变';

const RUN1_TO_V2: TranscriptItem[] = [
  { kind: 'run', at: '23:40', machine: MACHINE_NAME },
  { kind: 'user', text: '开始执行任务', seq: 15, title: R8_TITLE },
  {
    kind: 'robot',
    paragraphs: [
      {
        segments: [{ text: '任务明确：在 README.md 末尾追加探针行，直接规划。' }],
      },
    ],
  },
  { kind: 'note', text: '{name} 发起了 AI 审核', vars: { name: 'Alice Chen' } },
  REVIEW_MESSAGE,
  ADJUST_V2_MESSAGE,
];

const RUN1_TO_V3: TranscriptItem[] = [
  ...RUN1_TO_V2,
  { kind: 'user', text: REJECT_FEEDBACK },
  ADJUST_V3_MESSAGE,
];

function detailV3(now: number): FixtureSet {
  return {
    todos: [failed12, review13, probe15('confirm', r8(23, 56))],
    now,
    detail: {
      transcript: RUN1_TO_V3,
      doc: DOC_V3,
    },
  };
}

const RUN1_FAILED: TranscriptItem[] = [
  ...RUN1_TO_V3,
  { kind: 'user', text: '确认' },
  {
    kind: 'robot',
    paragraphs: [
      {
        segments: [
          { text: '已在 ' },
          { text: 'README.md', style: 'code' },
          { text: ' 末尾追加一行 ' },
          { text: MANUAL, style: 'code' },
          { text: '，验证通过：' },
          { text: 'tail -1', style: 'code' },
          { text: ' 与 ' },
          { text: 'git diff', style: 'code' },
          { text: ' 均确认仅新增该行，其余内容未改动。' },
        ],
      },
    ],
    footer: { seconds: 29 },
  },
  { kind: 'note', text: '{name} 发起了合并', vars: { name: 'Alice Chen' } },
  {
    kind: 'fail',
    label: '运行该任务的执行机已离线',
    body: '请将这台执行机重新上线。这一步不会改派到其他执行机。',
    raw: 'machine offline: dev-mac stopped heartbeating',
  },
];

function detailFailed15(now: number): FixtureSet {
  return {
    todos: [failed12, probe15('failed', r8n(0, 0))],
    now,
    detail: { transcript: RUN1_FAILED, changes: CHANGES_15 },
  };
}

const REUSED_TRANSCRIPT: TranscriptItem[] = [
  { kind: 'run', at: '00:02' },
  { kind: 'user', text: '开始执行任务', seq: 15, title: R8_TITLE },
  { kind: 'robot', paragraphs: [{ segments: [{ text: '复用了上一次运行的方案。' }] }] },
  { kind: 'run', machine: MACHINE_NAME },
  { kind: 'user', text: '确认' },
  { kind: 'streaming', seconds: 1, label: '连接执行机…' },
];

const REUSED_REVIEW_TRANSCRIPT: TranscriptItem[] = [
  ...REUSED_TRANSCRIPT.slice(0, 5),
  {
    kind: 'robot',
    paragraphs: [
      {
        segments: [
          {
            text: '已在 README.md 末尾追加一行 r8 dynamic probe（任务标题要求的具体文字，与之前计划中占位的 ',
          },
          { text: MANUAL, style: 'code' },
          { text: ' 不同，故以任务标题为准），' },
          { text: 'git diff', style: 'code' },
          { text: ' 确认仅新增了这一行，未改动其他内容。' },
        ],
      },
    ],
    footer: { seconds: 49 },
  },
];

export const detailFailed12: FixtureSet = {
  todos: [failed12, review13],
  now: r8(23, 14),
  detail: { transcript: transcript12('17:38'), changes: CHANGES_12 },
};

export const boardFailed: FixtureSet = {
  todos: [failed12, review13],
  now: r8(23, 14),
  schedules: [],
  project: projectContent,
};

export const rerunDialog12: FixtureSet = {
  ...detailFailed12,
  overlay: { kind: 'rerun' },
};

export const planOpenReview: FixtureSet = {
  todos: [probeTodo('done', r7(13, 37))],
  now: r7(13, 40),
  detail: {
    transcript: [...PROBE_BUILD_OPEN, PROBE_BUILD_RESULT],
    doc: DOC_V2,
    changes: probeChanges(true),
  },
};

const MD_SAMPLE = [
  '## 检查结果',
  '',
  '仓库根目录内容如下，运行 `ls -la` 的输出已折叠在上方工具行。',
  '',
  '1. 第一步：确认目录',
  '   - 子项 A',
  '   - 子项 B',
  '2. 第二步：打印问候',
  '',
  '- 顶层要点',
  '  - 嵌套要点',
  '',
  '- [x] 查 pi 模型上下文是不是都 1M',
  '- [~] 开票沉淀注释规则',
  '- [ ] 通读 poteto 的推文观点',
  '- [ ] 重排模型清单和派活方案',
  '',
  '```sh',
  'total 16',
  'drwxr-xr-x  4 xmon  staff  128 Sep 30 10:00 .',
  '```',
].join('\n');

const MD_TOOL_PILLS = ['bash ls -la', 'bash echo "hello from cairn"'];
const MD_TOOL_OUTPUTS = [
  'total 16\ndrwxr-xr-x@ 4 xmon  staff  128 Sep 30 10:00 .\ndrwxr-xr-x@ 6 xmon  staff  192 Sep 30 09:00 ..',
  'hello from cairn',
];

const MD_TOOLOUT_TRANSCRIPT: TranscriptItem[] = [
  { kind: 'run', at: '13:35', machine: 'studioMac-0001' },
  {
    kind: 'user',
    text: '列出仓库根目录并打印一句问候',
    seq: 9,
    title: '在 README.md 末尾追加一行「r7 rebaseline probe」',
  },
  {
    kind: 'work',
    id: 'md-work',
    steps: MD_TOOL_PILLS.map((label, index) => ({
      kind: 'call',
      id: `md-call-${index}`,
      action: 'run',
      label: 'bash',
      description: label.replace(/^bash /, ''),
      command: label.replace(/^bash /, ''),
      seconds: index === 0 ? 9 : 10,
      output: MD_TOOL_OUTPUTS[index] ?? null,
      error: false,
      running: false,
      unfinished: false,
    })),
  },
  { kind: 'robot', markdown: MD_SAMPLE, footer: { seconds: 12 } },
];

export const mdToolout: FixtureSet = {
  todos: [probeTodo('done', r7(13, 37))],
  now: r7(13, 40),
  detail: {
    transcript: MD_TOOLOUT_TRANSCRIPT,
    doc: DOC_V2,
    changes: probeChanges(true),
  },
};

const AGENT_TODO_TRANSCRIPT: TranscriptItem[] = [
  ...PROBE_BUILD_OPEN,
  {
    kind: 'agent-todo',
    items: [
      { text: '通读 poteto 的推文观点', state: 'todo' },
      { text: '开票沉淀注释规则', state: 'doing' },
      { text: '查 pi 模型上下文是不是都 1M', state: 'done' },
      { text: '重排模型清单和派活方案', state: 'todo' },
    ],
  },
  { kind: 'streaming', seconds: 12, label: '模型思考中…' },
];

export const agentTodoLive: FixtureSet = {
  todos: [probeTodo('building', r7(13, 35))],
  now: r7(13, 36),
  detail: {
    transcript: AGENT_TODO_TRANSCRIPT,
    doc: DOC_V2,
  },
};

const CODE_SAMPLE = [
  '统计词频的函数如下：',
  '',
  '```python',
  'from collections import Counter',
  '',
  'counts = Counter(text.split())',
  '```',
].join('\n');

const CODE_TRANSCRIPT: TranscriptItem[] = [
  { kind: 'run', at: '13:35', machine: MACHINE_NAME },
  {
    kind: 'user',
    text: CODE_SAMPLE,
    markdown: CODE_SAMPLE,
    seq: 9,
    title: '在 README.md 末尾追加一行「r7 rebaseline probe」',
  },
  { kind: 'robot', markdown: CODE_SAMPLE, footer: { seconds: 12 } },
];

export const codeHighlight: FixtureSet = {
  todos: [probeTodo('done', r7(13, 37))],
  now: r7(13, 40),
  detail: {
    transcript: CODE_TRANSCRIPT,
    doc: DOC_V2,
    changes: probeChanges(true),
  },
  chief: {
    bound: true,
    modelSlot: 'claude-sonnet-5 · 默认',
    threadTitle: 'Python 代码高亮',
    stream: [
      {
        kind: 'user',
        id: 'code-highlight-user',
        text: CODE_SAMPLE,
        markdown: CODE_SAMPLE,
        createdAt: r7(13, 36),
      },
      {
        kind: 'robot',
        id: 'code-highlight-robot',
        markdown: CODE_SAMPLE,
        seconds: '8s',
        createdAt: r7(13, 37),
      },
    ],
  },
};

export const revisionStreaming: FixtureSet = {
  todos: [failed12, review13, probe15('planning', r8(23, 55))],
  now: r8(23, 55),
  detail: {
    transcript: [
      ...RUN1_TO_V2,
      { kind: 'user', text: REJECT_FEEDBACK },
      { kind: 'streaming', seconds: 1, label: '处理中…' },
    ],
    doc: DOC_V2,
  },
};

export const detailV3Collapsed: FixtureSet = detailV3(r8(23, 58));

export const detailFailed15Set: FixtureSet = detailFailed15(r8n(0, 1));

export const rerunDialog15: FixtureSet = {
  ...detailFailed15(r8n(0, 1)),
  overlay: { kind: 'rerun' },
};

export const reusePanel15: FixtureSet = {
  ...detailFailed15(r8n(0, 1)),
  overlay: { kind: 'reuse' },
};

export const reusedBuilding: FixtureSet = {
  todos: [failed12, review13, probe15('building', r8n(0, 2))],
  now: r8n(0, 2),
  detail: { transcript: REUSED_TRANSCRIPT, doc: DOC_V3 },
};

export const history15: FixtureSet = {
  todos: [failed12, review13, probe15('done', r8n(0, 2))],
  now: r8n(0, 3),
  detail: { transcript: REUSED_REVIEW_TRANSCRIPT, changes: CHANGES_15 },
};

export const revisionChain: FixtureSet = {
  todos: [failed12, review13, probe15('confirm', r8(23, 44))],
  now: r8(23, 45),
  detail: {
    transcript: RUN1_TO_V2.slice(0, 4),
    doc: DOC_V1,
  },
};
