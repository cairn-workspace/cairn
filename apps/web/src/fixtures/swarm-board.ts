import type { TodoBoardResponse, TodoSwarmSummary } from '@cairn/shared';
import { legacyDone, legacyReview, r7 } from './core.js';
import type { FixtureSet, TodoRecord } from './records.js';

function svgDataUrl(svg: string): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

const BEFORE_SHOT_SRC = svgDataUrl(
  `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="500" viewBox="0 0 800 500">
    <rect width="800" height="500" fill="#f4f4f4"/>
    <rect x="32" y="28" width="736" height="444" rx="14" fill="#ffffff" stroke="#e2e2e4"/>
    <rect x="56" y="54" width="220" height="22" rx="6" fill="#ebebec"/>
    <rect x="56" y="96" width="688" height="108" rx="12" fill="#fee9e7" stroke="#d98c7d"/>
    <text x="80" y="138" font-family="-apple-system,sans-serif" font-size="18" font-weight="600" fill="#c41e2a">390px 对比检查：胶囊右侧溢出 28px</text>
    <text x="80" y="172" font-family="-apple-system,sans-serif" font-size="14" fill="#5f6165">成员标签未折行导致横向滚动条出现，需改为自动折行并收紧间距</text>
    <rect x="56" y="232" width="688" height="196" rx="12" fill="#f5f6f7"/>
    <rect x="80" y="264" width="320" height="32" rx="8" fill="#ffffff" stroke="#d0d2d6"/>
    <rect x="420" y="264" width="380" height="32" rx="8" fill="#f3e6c8" stroke="#d49a1c"/>
  </svg>`,
);

const AFTER_SHOT_SRC = svgDataUrl(
  `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="500" viewBox="0 0 800 500">
    <rect width="800" height="500" fill="#f4f4f4"/>
    <rect x="32" y="28" width="736" height="444" rx="14" fill="#ffffff" stroke="#e2e2e4"/>
    <rect x="56" y="54" width="240" height="22" rx="6" fill="#e6effc"/>
    <rect x="56" y="96" width="688" height="108" rx="12" fill="#f2f7fd" stroke="#0667d8"/>
    <text x="80" y="138" font-family="-apple-system,sans-serif" font-size="18" font-weight="600" fill="#0667d8">复核通过：1440px 与 390px 零横向溢出</text>
    <text x="80" y="172" font-family="-apple-system,sans-serif" font-size="14" fill="#1f2328">浅色 / 深色对比度均高于 4.5:1，灯箱大图与键盘焦点环验证通过</text>
    <rect x="56" y="232" width="688" height="196" rx="12" fill="#fbfbfb" stroke="#e2e2e4"/>
    <rect x="80" y="262" width="180" height="28" rx="14" fill="#e6effc"/>
    <rect x="272" y="262" width="160" height="28" rx="14" fill="#ebebec"/>
    <rect x="80" y="308" width="640" height="92" rx="12" fill="#f5f6f7"/>
  </svg>`,
);

const SWARM_BOUNCED_ID = 'todo-swarm-ui-bounced';
const SWARM_VERIFYING_ID = 'todo-swarm-api-verifying';
const SWARM_APPROVED_ID = 'todo-swarm-docs-approved';
const SWARM_EMPTY_ID = 'todo-swarm-empty';

const bouncedSummary: TodoSwarmSummary = {
  stage: 'bounced',
  tier: 'L2',
  messageCount: 5,
  bounceRound: 2,
  maxBounceRounds: 3,
  lastSeq: 5,
  lastActivityAt: r7(14, 18),
  verifierSessionId: 'oar-verifier-ui-1',
  members: [
    {
      name: 'author',
      role: 'author',
      state: 'working',
      sessionId: 'oar-author-ui-1',
      runtime: 'claude',
      modelId: 'gemini-3-pro-neon',
    },
    {
      name: 'verifier',
      role: 'verifier',
      state: 'sleeping',
      sessionId: 'oar-verifier-ui-1',
      runtime: 'claude',
      modelId: 'claude-sonnet-4-6',
      readOnly: true,
    },
    {
      name: 'chief',
      role: 'chief',
      state: 'sleeping',
      sessionId: null,
    },
  ],
};

const verifyingSummary: TodoSwarmSummary = {
  stage: 'verifying',
  tier: 'L1',
  messageCount: 2,
  bounceRound: 0,
  maxBounceRounds: 3,
  lastSeq: 2,
  lastActivityAt: r7(14, 16),
  verifierSessionId: 'oar-verifier-api-1',
  members: [
    {
      name: 'author',
      role: 'author',
      state: 'sleeping',
      sessionId: 'oar-author-api-1',
      runtime: 'codex',
      modelId: 'gpt-5.4',
    },
    {
      name: 'verifier',
      role: 'verifier',
      state: 'working',
      sessionId: 'oar-verifier-api-1',
      runtime: 'claude',
      modelId: 'claude-opus-4-6',
      readOnly: true,
    },
  ],
};

const approvedSummary: TodoSwarmSummary = {
  stage: 'approved',
  tier: 'L2',
  messageCount: 2,
  bounceRound: 0,
  maxBounceRounds: 3,
  lastSeq: 2,
  lastActivityAt: r7(14, 10),
  verifierSessionId: 'oar-verifier-docs-1',
  members: [
    {
      name: 'author',
      role: 'author',
      state: 'done',
      sessionId: 'oar-author-docs-1',
    },
    {
      name: 'verifier',
      role: 'verifier',
      state: 'done',
      sessionId: 'oar-verifier-docs-1',
      readOnly: true,
    },
  ],
};

const bouncedTodo: TodoRecord = {
  ...legacyReview,
  id: SWARM_BOUNCED_ID,
  seqNum: 98,
  title: '接入原生蜂群黑板胶囊与右侧黑板视图',
  spec: '在 Coordinator 对话任务树加入可折叠蜂群胶囊，并在右侧实现只读复核黑板与灯箱截图预览',
  phase: 'building',
  phaseAt: r7(14, 18),
  section: 'working',
  latestBuildId: 'oar-author-ui-1',
  execution: {
    runtime: 'claude',
    modelId: 'gemini-3-pro-neon',
    provider: 'google',
  },
  swarm: bouncedSummary,
};

const verifyingTodo: TodoRecord = {
  ...legacyReview,
  id: SWARM_VERIFYING_ID,
  seqNum: 99,
  title: '补全黑板 SSE 增量广播与只读复核沙箱约束',
  spec: '校验黑板路由权限、@mention 唤醒与只读工具限制',
  phase: 'building',
  phaseAt: r7(14, 16),
  section: 'working',
  latestBuildId: 'oar-author-api-1',
  execution: {
    runtime: 'codex',
    modelId: 'gpt-5.4',
    provider: 'openai',
  },
  swarm: verifyingSummary,
};

const approvedTodo: TodoRecord = {
  ...legacyDone,
  id: SWARM_APPROVED_ID,
  seqNum: 97,
  title: '同步多端模型路由表的键盘焦点与暗色对比度',
  spec: '检查浅色与深色模式下所有按钮焦点环与对比度',
  phase: 'done',
  phaseAt: r7(14, 10),
  section: 'resolved',
  verified: true,
  latestBuildId: 'oar-author-docs-1',
  swarm: approvedSummary,
};

const bouncedBoard: TodoBoardResponse = {
  todoId: SWARM_BOUNCED_ID,
  head: 5,
  summary: bouncedSummary,
  members: bouncedSummary.members ?? [],
  messages: [
    {
      id: 'bm-1',
      seq: 1,
      todoId: SWARM_BOUNCED_ID,
      senderKind: 'author',
      senderName: 'author',
      sessionId: 'oar-author-ui-1',
      mentions: ['verifier'],
      statusTag: 'ready',
      body: '@verifier [ready] 已完成任务树蜂群胶囊与右侧黑板初版，i18n 与设计词表测试均已通过，请检查 1440px 与 390px 实机截图。',
      attachmentIds: ['att-swarm-before'],
      attachments: [
        {
          id: 'att-swarm-before',
          fileName: 'swarm-390-before.svg',
          mimeType: 'image/svg+xml',
        },
      ],
      createdAt: r7(14, 2),
    },
    {
      id: 'bm-2',
      seq: 2,
      todoId: SWARM_BOUNCED_ID,
      senderKind: 'verifier',
      senderName: 'verifier',
      sessionId: 'oar-verifier-ui-1',
      mentions: ['author'],
      statusTag: 'bounce',
      body: '@author [bounce] 第 1 轮复核未通过：390px 宽度下顶部成员标签未折行，导致右侧出现 28px 横向滚动；请改为自动折行并遵循 4px 间距步进。',
      attachmentIds: ['att-swarm-before'],
      attachments: [
        {
          id: 'att-swarm-before',
          fileName: 'swarm-390-before.svg',
          mimeType: 'image/svg+xml',
        },
      ],
      createdAt: r7(14, 6),
    },
    {
      id: 'bm-3',
      seq: 3,
      todoId: SWARM_BOUNCED_ID,
      senderKind: 'author',
      senderName: 'author',
      sessionId: 'oar-author-ui-1',
      mentions: ['verifier'],
      statusTag: 'ready',
      body: '@verifier [ready] 已修正成员标签折行与间距步进，补充深色模式对比度校验并更新截图。',
      attachmentIds: ['att-swarm-after'],
      attachments: [
        {
          id: 'att-swarm-after',
          fileName: 'swarm-verify-after.svg',
          mimeType: 'image/svg+xml',
        },
      ],
      createdAt: r7(14, 11),
    },
    {
      id: 'bm-4',
      seq: 4,
      todoId: SWARM_BOUNCED_ID,
      senderKind: 'verifier',
      senderName: 'verifier',
      sessionId: 'oar-verifier-ui-1',
      mentions: ['author'],
      statusTag: 'bounce',
      body: '@author [bounce] 第 2 轮复核：布局与暗色对比度已达标，但底部输入框点击成员标签后未自动聚焦，请补齐聚焦行为与单测。',
      attachmentIds: [],
      attachments: [],
      createdAt: r7(14, 15),
    },
    {
      id: 'bm-5',
      seq: 5,
      todoId: SWARM_BOUNCED_ID,
      senderKind: 'author',
      senderName: 'author',
      sessionId: 'oar-author-ui-1',
      mentions: ['verifier'],
      statusTag: 'note',
      body: '已收到第 2 轮反馈，正在补齐点击 @成员 后的输入框聚焦与单元测试。',
      attachmentIds: [],
      attachments: [],
      createdAt: r7(14, 18),
    },
  ],
};

const verifyingBoard: TodoBoardResponse = {
  todoId: SWARM_VERIFYING_ID,
  head: 2,
  summary: verifyingSummary,
  members: verifyingSummary.members ?? [],
  messages: [
    {
      id: 'bm-v1',
      seq: 1,
      todoId: SWARM_VERIFYING_ID,
      senderKind: 'author',
      senderName: 'author',
      sessionId: 'oar-author-api-1',
      mentions: ['verifier'],
      statusTag: 'ready',
      body: '@verifier [ready] 已实现黑板接口、SSE 增量广播及只读工具拦截，服务端单元测试 28/28 通过。',
      attachmentIds: [],
      attachments: [],
      createdAt: r7(14, 12),
    },
    {
      id: 'bm-v2',
      seq: 2,
      todoId: SWARM_VERIFYING_ID,
      senderKind: 'verifier',
      senderName: 'verifier',
      sessionId: 'oar-verifier-api-1',
      mentions: ['author'],
      statusTag: 'note',
      body: '正在以只读工作区复核迁移脚本与打回轮次上限边界测试。',
      attachmentIds: [],
      attachments: [],
      createdAt: r7(14, 16),
    },
  ],
};

const approvedBoard: TodoBoardResponse = {
  todoId: SWARM_APPROVED_ID,
  head: 2,
  summary: approvedSummary,
  members: approvedSummary.members ?? [],
  messages: [
    {
      id: 'bm-a1',
      seq: 1,
      todoId: SWARM_APPROVED_ID,
      senderKind: 'author',
      senderName: 'author',
      sessionId: 'oar-author-docs-1',
      mentions: ['verifier'],
      statusTag: 'ready',
      body: '@verifier [ready] 已完成路由表焦点环与深色模式对比度修复，设计门禁全部通过。',
      attachmentIds: ['att-swarm-after'],
      attachments: [
        {
          id: 'att-swarm-after',
          fileName: 'swarm-verify-after.svg',
          mimeType: 'image/svg+xml',
        },
      ],
      createdAt: r7(14, 5),
    },
    {
      id: 'bm-a2',
      seq: 2,
      todoId: SWARM_APPROVED_ID,
      senderKind: 'verifier',
      senderName: 'verifier',
      sessionId: 'oar-verifier-docs-1',
      mentions: ['chief'],
      statusTag: 'done',
      body: '@chief [done] 独立只读复核通过：1440px 与 390px 浅色与深色对比度及无障碍检查均为 0 违规，可向用户汇报。',
      attachmentIds: ['att-swarm-after'],
      attachments: [
        {
          id: 'att-swarm-after',
          fileName: 'swarm-verify-after.svg',
          mimeType: 'image/svg+xml',
        },
      ],
      createdAt: r7(14, 10),
    },
  ],
};

export const chiefSwarmBoard: FixtureSet = {
  todos: [bouncedTodo, verifyingTodo, approvedTodo],
  now: r7(14, 20),
  attachments: {
    'att-swarm-before': { src: BEFORE_SHOT_SRC },
    'att-swarm-after': { src: AFTER_SHOT_SRC },
  },
  swarmBoards: {
    [SWARM_BOUNCED_ID]: bouncedBoard,
    [SWARM_VERIFYING_ID]: verifyingBoard,
    [SWARM_APPROVED_ID]: approvedBoard,
  },
  chief: {
    bound: true,
    modelSlot: 'claude-sonnet-4-6 · 默认',
    threadTitle: '原生蜂群协作黑板与复核闭环',
    stream: [
      { kind: 'user', text: '帮我把蜂群黑板的前后端闭环和暗色对比度一起做完，验收通过再告诉我。' },
      {
        kind: 'robot',
        markdown:
          '已拆分并启动 3 个任务，内部编写与只读复核将在各自黑板内闭环推进，复核通过后我会统一向你汇报结果。',
        seconds: '',
      },
      {
        kind: 'task-card',
        id: 'card-swarm-bounced',
        todoId: SWARM_BOUNCED_ID,
        projectId: bouncedTodo.projectId,
        seq: bouncedTodo.seqNum,
        title: bouncedTodo.title,
      },
      {
        kind: 'task-card',
        id: 'card-swarm-verifying',
        todoId: SWARM_VERIFYING_ID,
        projectId: verifyingTodo.projectId,
        seq: verifyingTodo.seqNum,
        title: verifyingTodo.title,
      },
      {
        kind: 'task-card',
        id: 'card-swarm-approved',
        todoId: SWARM_APPROVED_ID,
        projectId: approvedTodo.projectId,
        seq: approvedTodo.seqNum,
        title: approvedTodo.title,
      },
    ],
  },
};

const emptySwarmTodo: TodoRecord = {
  ...legacyReview,
  id: SWARM_EMPTY_ID,
  seqNum: 100,
  title: '待触发黑板协作的轻量任务',
  spec: '尚未产生黑板消息时的空态展示检查',
  phase: 'building',
  phaseAt: r7(14, 19),
  section: 'working',
  latestBuildId: 'oar-author-empty-1',
  swarm: {
    stage: 'authoring',
    tier: 'L1',
    messageCount: 0,
    bounceRound: 0,
    maxBounceRounds: 3,
    lastSeq: 0,
    members: [
      {
        name: 'author',
        role: 'author',
        state: 'working',
        sessionId: 'oar-author-empty-1',
      },
    ],
  },
};

export const chiefSwarmBoardEmpty: FixtureSet = {
  todos: [emptySwarmTodo],
  now: r7(14, 20),
  swarmBoards: {
    [SWARM_EMPTY_ID]: {
      todoId: SWARM_EMPTY_ID,
      head: 0,
      summary: emptySwarmTodo.swarm ?? null,
      members: emptySwarmTodo.swarm?.members ?? [],
      messages: [],
    },
  },
  chief: {
    bound: true,
    modelSlot: 'claude-sonnet-4-6 · 默认',
    threadTitle: '黑板空态检查',
    stream: [
      { kind: 'user', text: '启动一个轻量任务，确认黑板暂无动态时的展示。' },
      {
        kind: 'robot',
        markdown: '任务已启动，你可以随时打开右侧黑板查看后续协作记录。',
        seconds: '',
      },
      {
        kind: 'task-card',
        id: 'card-swarm-empty',
        todoId: SWARM_EMPTY_ID,
        projectId: emptySwarmTodo.projectId,
        seq: emptySwarmTodo.seqNum,
        title: emptySwarmTodo.title,
      },
    ],
  },
};
