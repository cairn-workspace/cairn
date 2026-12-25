const sections = [
  {
    title: ['Get started', '快速开始'],
    links: [
      ['Install Cairn', '安装 Cairn', 'docs/install'],
      ['Connect a model', '接入模型', 'docs/models'],
      ['Use ChatGPT', '使用已有的 ChatGPT 订阅', 'guides/chatgpt-codex-subscribers', 'guides/chatgpt-dingyue-mian-cli-pao-agent'],
      ['Your first task', '第一个任务', 'docs/first-task'],
    ],
  },
  {
    title: ['How Cairn works', '工作原理'],
    links: [
      ['The three components', '三个组件如何配合', 'docs/intro'],
      ['How a task runs', '一次任务如何运行', 'docs/how-it-works'],
      ['Connect a runner', '连接执行机', 'docs/runner'],
      ['Parallel tasks', '并行任务与工作区隔离', 'guides/run-parallel-claude-code-agents-mac', 'guides/mac-duo-claude-code-bingxing-worktree'],
    ],
  },
  {
    title: ['Remote access', '远程与部署'],
    links: [
      ['Keep a Mac mini online', '让 Mac mini 全天接单', 'guides/mac-mini-always-on-runner', 'guides/mac-mini-24-xiaoshi-tuoguan-agent'],
      ['Access from your phone', '手机远程访问', 'guides/setup-tailscale-mobile-access', 'guides/shouji-tailscale-yuancheng-shenpi'],
      ['Connect messaging apps', '接入消息渠道', 'guides/connect-telegram-slack-im-notifications', 'guides/wechat-telegram-jieru-agent-tongzhi'],
      ['Self-host on Linux', 'Linux 自托管', 'guides/run-cairn-headless-linux-server-docker', 'guides/linux-fuwuqi-docker-zituoguan-jinjie'],
    ],
  },
  {
    title: ['Help & privacy', '排障与隐私'],
    links: [
      ['First launch on macOS', 'macOS 首次打开受阻', 'guides/macos-gatekeeper-blocks-cairn-first-launch', 'guides/macos-shouci-dakali-weigonozheng-jiejue'],
      ['Tasks stuck in queue', '任务一直在排队', 'guides/tasks-stuck-in-queued', 'guides/renwu-yizhi-queued-paicha'],
      ['Code and credentials', '代码与密钥存放在哪', 'guides/keep-source-code-and-api-keys-local', 'guides/daima-miyao-bu-chujia-bendi-yinsi'],
      ['FAQ', '常见问题', 'docs/faq'],
    ],
  },
];

const featureSections = [
  {
    title: ['Everyday use', '日常使用'],
    links: [
      ['Talk to the Coordinator', '和 Coordinator 对话', 'docs/coordinator'],
      ['Follow and ship tasks', '跟进并交付任务', 'docs/tasks'],
      ['Projects and repositories', '项目与仓库', 'docs/projects'],
      ['Schedules', '定时', 'docs/schedules'],
      ['Memory', '记忆', 'docs/memory'],
      ['Skills', '技能', 'docs/skills'],
      ['Search and usage', '搜索与用量', 'docs/search-and-usage'],
    ],
  },
  {
    title: ['Connect & control', '连接与控制'],
    links: [
      ['Apps', '应用', 'docs/apps'],
      ['Secrets and variables', '密钥与环境变量', 'docs/secrets'],
      ['Chat apps', '聊天应用', 'docs/chat-apps'],
      ['Remote access and notifications', '远程访问与通知', 'docs/remote-access'],
      ['Browser and computers', '浏览器与电脑', 'docs/computers'],
      ['Agents, accounts and models', '运行环境、账号与模型', 'docs/runtimes'],
      ['Desktop app', '桌面应用', 'docs/desktop-app'],
    ],
  },
  {
    title: ['Reference', '参考'],
    links: [
      ['Settings at a glance', '设置一览', 'docs/settings'],
      ['Command line', '命令行', 'docs/cli'],
      ['Configuration', '配置项', 'docs/configuration'],
      ['Keyboard shortcuts', '快捷键', 'docs/shortcuts'],
    ],
  },
];

const architectureGroupSections = [
  {
    title: ['Architecture', '系统架构'],
    collapsed: false,
    links: [
      ['Architecture overview', '系统架构总览', 'docs/architecture'],
      ['01. System overview', '01. 系统全景与部署拓扑', 'docs/architecture/01-system-overview'],
      ['02. Coordinator and tasks', '02. Coordinator 与任务编排', 'docs/architecture/02-coordinator-and-tasks'],
      ['03. Merge queue and delivery', '03. 合并队列与交付闭环', 'docs/architecture/03-merge-queue-and-delivery'],
      ['04. Runners and workspaces', '04. 执行机与工作区隔离', 'docs/architecture/04-daemon-runners-and-workspaces'],
      ['05. OAR runtime boundary', '05. OAR 运行时边界', 'docs/architecture/05-oar-runtime-and-harnesses'],
      ['06. Models and routing', '06. 模型、账号与路由调度', 'docs/architecture/06-models-accounts-and-routing'],
      ['07. Storage, memory and skills', '07. 存储、记忆与技能', 'docs/architecture/07-storage-memory-and-skills'],
      ['08. Integrations and computer use', '08. 集成、IM 与电脑控制', 'docs/architecture/08-integrations-channels-and-computer-use'],
      ['09. Clients and realtime sync', '09. 客户端与实时同步', 'docs/architecture/09-clients-realtime-and-local-first'],
      ['10. Security, TLA+ and ops', '10. 安全、TLA+ 与运维', 'docs/architecture/10-security-verification-and-operations'],
      ['11. Agent ADE comparison', '11. Agent ADE 架构对比', 'docs/architecture/11-agent-ade-comparison'],
      ['12. Protocols and budgets', '12. 协议契约与性能预算', 'docs/architecture/12-protocol-contracts-and-schemas'],
      ['13. Failure modes (FMEA)', '13. 故障模式与恢复 (FMEA)', 'docs/architecture/13-failure-modes-and-fmea'],
      ['14. Events and state catalog', '14. 领域事件与状态目录', 'docs/architecture/14-domain-events-and-state-catalog'],
      ['15. Contributor guide', '15. 贡献者与工程指南', 'docs/architecture/15-contributor-engineering-guide'],
      ['16. Agent settings control plane', '16. Agent 设置控制面', 'docs/architecture/16-agent-settings-control-plane'],
    ],
  },
  {
    title: ['Decision records (ADRs)', '架构决策 (ADR)'],
    collapsed: true,
    links: [
      ['ADR overview', 'ADR 总览', 'docs/adr'],
      ['ADR-0001: Worktrees + CoW', 'ADR-0001: Worktree + CoW', 'docs/adr/0001-git-worktree-and-cow-over-layerfs'],
      ['ADR-0002: OAR runtime seam', 'ADR-0002: OAR 运行时边界', 'docs/adr/0002-single-oar-runtime-boundary'],
      ['ADR-0003: SQLite WAL', 'ADR-0003: SQLite WAL', 'docs/adr/0003-sqlite-wal-single-control-plane'],
      ['ADR-0004: Outbound Runner WS', 'ADR-0004: 纯出站执行机协议', 'docs/adr/0004-outbound-only-runner-websocket'],
      ['ADR-0005: @cairn/shared SSOT', 'ADR-0005: @cairn/shared 单一真源', 'docs/adr/0005-shared-single-source-of-truth'],
      ['ADR-0006: Native nsh client', 'ADR-0006: 原生 nsh 客户端', 'docs/adr/0006-native-nsh-client-and-local-first-host'],
      ['ADR-0007: Commit-bound merge card', 'ADR-0007: 绑定 Commit 合并卡', 'docs/adr/0007-confirmed-merge-card-over-auto-ship'],
      ['ADR-0008: TLA+ & ratchet CI gates', 'ADR-0008: TLA+ 与棘轮门禁', 'docs/adr/0008-formal-tla-and-ratchet-ci-gates'],
      ['ADR-0009: P2P UDP & 443 relay fallback', 'ADR-0009: P2P UDP 打洞与 443 中继回退', 'docs/adr/0009-p2p-udp-hole-punching-with-443-relay-fallback'],
    ],
  },
];

const homeArchitectureSections = [
  {
    title: ['Architecture', '系统架构'],
    links: [
      ['Architecture overview', '系统架构总览', 'docs/architecture'],
      ['Agent ADE comparison', 'Agent ADE 架构对比', 'docs/architecture/11-agent-ade-comparison'],
      ['Failure modes (FMEA)', '故障模式与恢复', 'docs/architecture/13-failure-modes-and-fmea'],
      ['Decision records (ADRs)', '架构决策 (ADR)', 'docs/adr'],
    ],
  },
];

export function manual(lang) {
  const zh = lang === 'zh';
  const locale = zh ? 1 : 0;
  const base = zh ? '/zh-cn/' : '/';
  const toGroup = ({ title, links, collapsed = false }) => ({
    label: title[locale],
    collapsed,
    entries: links.map(([enLabel, zhLabel, slug, localized = slug]) => ({
      label: zh ? zhLabel : enLabel,
      href: `${base}${zh ? localized : slug}/`,
    })),
  });
  const groups = sections.map(toGroup);
  const homeGroups = [...groups, ...homeArchitectureSections.map(toGroup)];
  const features = featureSections.map(toGroup);
  const architectureSections = architectureGroupSections.map(toGroup);
  const index = { label: zh ? '全部指南' : 'All guides', href: `${base}guides/` };
  const topics = zh
    ? [
        ['自定义模型端点', 'guonei-zhongzhuan-zidingyi-api-jieru'],
        ['对比 Conductor 和 Vibe Kanban', 'cairn-duibi-conductor-vibe-kanban'],
        ['对比 OpenClaw', 'cairn-duibi-openclaw'],
      ]
    : [
        ['Claude Code subscriptions', 'claude-code-subscribers'],
        ['Multiple machines and VPS', 'multi-machine-linux-vps-runners'],
        ['Local-first architecture', 'privacy-local-first-developers'],
      ];
  const guides = {
    label: zh ? '专题指南' : 'Guides',
    entries: [index, ...topics.map(([label, slug]) => ({ label, href: `${base}guides/${slug}/` }))],
  };
  return { groups, homeGroups, features, architectureSections, guides, index };
}
