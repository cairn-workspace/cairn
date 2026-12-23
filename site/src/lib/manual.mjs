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

export function manual(lang) {
  const zh = lang === 'zh';
  const locale = zh ? 1 : 0;
  const base = zh ? '/zh-cn/' : '/';
  const toGroup = ({ title, links }) => ({
    label: title[locale],
    entries: links.map(([enLabel, zhLabel, slug, localized = slug]) => ({
      label: zh ? zhLabel : enLabel,
      href: `${base}${zh ? localized : slug}/`,
    })),
  });
  const groups = sections.map(toGroup);
  const features = featureSections.map(toGroup);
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
  return { groups, features, guides, index };
}
