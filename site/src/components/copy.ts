import siteConfig from '../../../packages/shared/src/data/site-config.json' with { type: 'json' };

export type Lang = 'zh' | 'en';

const repo = siteConfig.githubRepoUrl;

export const links = {
  repo,
  releases: `${repo}/releases/latest`,
  discussions: `${repo}/discussions`,
  issues: `${repo}/issues`,
  security: `${repo}/blob/main/SECURITY.md`,
  license: `${repo}/blob/main/LICENSE`,
};

export const copy = {
  zh: {
    htmlLang: 'zh-CN',
    home: '/zh-cn/',
    docs: '/zh-cn/docs/intro/',
    installHref: '/zh-cn/docs/install/',
    firstTask: '/zh-cn/docs/first-task/',
    other: { href: '/', label: 'EN', name: 'English' },
    skipToContent: '跳到正文',
    navLabel: '主导航',
    footerNavLabel: '页脚导航',
    title: 'Cairn：越干越会干的 agent harness',
    description:
      'Cairn 是开源（Apache-2.0）的桌面 agent harness（macOS、Windows、Linux），也可自托管：agent 跑在你自己的电脑上、用你已有的模型订阅；你纠正过的事、重复犯的错和失败的教训，会变成它下一次的本事。',
    nav: {
      docs: '文档',
      github: 'GitHub',
      how: '怎么用',
      why: '能力',
      install: '安装',
      theme: '切换深浅色',
      themeToDark: '切换到深色',
      themeToLight: '切换到浅色',
      cta: '下载应用',
    },
    eyebrow: '开源 Apache-2.0 · macOS / Windows / Linux',
    h1: ['越干越会干，', '越用越懂你'],
    lede: 'Cairn 在你自己的电脑上、用你已经付费的模型订阅干活。你纠正过一次的事，它会记住；同一个错你说到第二次，它会提议在仓库里加一道检查；哪一轮失败了，下一次重试会带着这次的教训。',
    start: '下载桌面应用',
    installDocs: '查看安装文档',
    copy: '复制',
    copied: '已复制',
    compounds: {
      eyebrow: '复利闭环',
      title: '越干越会干',
      lede: '每一次纠正、复发和失败，都沉淀成它下一轮的本事。',
      stages: [
        {
          num: '01',
          title: '纠正一次 → 写入记忆',
          body: '你说一遍，它就记住，下次遇到相关的活自己想起来。',
          card: { label: '记忆', text: '「导出大表用流式写，别一次读进内存」' },
        },
        {
          num: '02',
          title: '二次复发 → 提议加仓库检查',
          body: '同一个错纠正到第二次，它提议开任务在仓库里加一道检查，你点头才装。',
          card: { label: '第 2 次同类纠正', action: '+ 提议新增仓库检查任务', wait: '等你拍板' },
        },
        {
          num: '03',
          title: '失败教训 → 带入下次重试',
          body: '哪一轮失败了，教训自动写进下一次重试的上下文。',
          card: { label: '第 1 轮失败教训自动注入', ok: '第 2 轮测试通过' },
        },
      ],
    },
    points: {
      title: '为什么是 Cairn',
      items: [
        {
          title: '记住你纠正过的事',
          claim: 'memory',
          body: '你说过一次「导出别一次读进内存」，下次碰到相关的活，它会自己想起来。哪一轮失败了，教训会写进下一次重试。',
        },
        {
          title: '同一个错再犯，就加一道检查',
          claim: 'repeat-check',
          body: '同一个错你纠正到第二次，Coordinator 会指出之前记下的那条规则，提议开个任务在仓库里加一道检查。你不点头，它不会自己装。',
        },
        {
          title: '你的机器，你的订阅',
          claim: 'own-machines',
          body: '每台电脑跑一个 Runner，每件事在自己的 git worktree 里做；直接用你已有的 ChatGPT / Codex、Claude Code 订阅或任意 API key。Cairn 不转售算力。',
        },
        {
          title: '撤不回的事，先停下来问你',
          claim: 'irreversible-approval',
          body: '合并代码、发出消息、删除东西、改动凭据之前，它都会停下来等你点头。',
        },
      ],
    },
    viz: {
      memory: { label: '记忆', text: '导出大表时用流式写，别一次读进内存', badge: '自动召回' },
      check: { label: '第二次纠正同一个错', action: '加一道仓库检查', wait: '等你点头才安装' },
      machines: [
        { name: 'MacBook Pro', state: '在线' },
        { name: 'Mac mini', state: '在线' },
        { name: 'Linux VPS', state: '在线' },
      ],
      providers: ['ChatGPT / Codex', 'Claude Code', 'API key'],
      markup: '0 算力加价',
      approval: { ask: '合并到 main？', no: '先不', yes: '同意', ops: ['删除分支', '发送外部消息'] },
    },
    fit: {
      title: '适合谁',
      yesTitle: '适合你，如果你',
      yes: [
        '写代码或天天和代码打交道，想把调研、改代码、跑测试交出去，自己只管拍板；',
        '有一台能一直开着的电脑、家里的主机或 VPS，出门时想用手机看看进展；',
        '已经在付 ChatGPT / Claude Code 订阅或有 API key，想把这份额度用起来，而不是再买一份云算力；',
        '希望源码、邮件和各种密钥都只留在自己的机器上。',
      ],
      noTitle: '不适合你，如果你想要',
      no: [
        { text: '供多人协作的团队版，带共享频道、角色权限与统一账单', alt: 'Amp Spaces', href: 'https://ampcode.com/docs/spaces' },
        { text: '单纯给本地 CLI 换层更顺手的图形外壳、自己全程盯着敲每一步', alt: 'T3 Code', href: 'https://github.com/pingdotgg/t3code' },
        { text: '把入口完全安在 Telegram、WhatsApp 等聊天软件里的轻量机器人', alt: 'OpenClaw', href: 'https://github.com/openclaw/openclaw' },
        { text: '现阶段零安装、开箱即用的纯云端托管服务', alt: null, href: null },
      ],
      altPrefix: '可以看看',
    },
    selling: {
      title: '“那你们卖什么？”',
      body: '现在什么都不卖。代码全部以 Apache-2.0 开源，没有付费才能用的功能。以后可能会有一个省心的托管版 Cairn Cloud，但自己运行永远免费、功能完整。',
      stats: [
        ['Apache-2.0', '全量开源'],
        ['0', '算力加价'],
        ['100%', '本地源码'],
      ],
    },
    install: {
      title: '下载应用，三分钟跑起第一件事',
      lede: 'macOS、Windows、Linux 桌面端已内置本地服务与执行器，打开安装包即可直接用，无需安装 Node.js 或敲命令行。无界面服务器可用 Docker 或源码自建。',
      tabs: ['桌面安装包', '多机命令行 Runner'],
      platforms: [
        { name: 'macOS', note: 'Apple Silicon 与 Intel' },
        { name: 'Windows', note: '桌面安装包' },
        { name: 'Linux', note: '桌面安装包' },
      ],
      steps: [
        {
          title: '让 Agent 一键安装（或一行命令）',
          body: '把 https://cairne.org/install.sh 交给 Claude Code / Codex / Cursor，或自己在 macOS 终端运行下面命令（自动校验 SHA-256、清除隔离标记，免「无法验证开发者」弹窗）；也可直接下载 DMG / Windows ZIP：',
          code: 'curl -fsSL https://cairne.org/install.sh | sh',
        },
        {
          title: '连接你现有的模型订阅',
          body: '打开应用进入「接入模型」，选 ChatGPT 订阅并用浏览器设备码登录（免配额外 Codex CLI），或接入 Claude Code 订阅与任意 API key，核对默认 Coordinator 模型。',
          code: null,
        },
        {
          title: '选定本机项目，派第一件真实任务',
          body: '选中硬盘上的本地代码目录，在主对话交代第一个小目标；如果还要把多台常开主机挂进同一个 Cairn，可在那台机器跑下面命令行节点。',
          code: 'curl -fsSL https://<your-cairn-server>/install-runner.sh | sh\ncairn start --server https://<your-cairn-server>',
        },
      ],
      more: '下载桌面应用',
      first: '完整安装与服务器文档',
    },
    footer: {
      tagline: 'Cairn 由 Cairn 自己开发。',
      cols: [
        { title: '开始', links: [
          { label: '文档', href: '/zh-cn/docs/intro/' },
          { label: '安装指南', href: '/zh-cn/docs/install/' },
          { label: '第一个任务', href: '/zh-cn/docs/first-task/' },
          { label: '常见问题', href: '/zh-cn/docs/faq/' },
        ] },
        { title: '专题指南', links: [
          { label: 'Claude Code 订阅', href: '/zh-cn/guides/claude-code-subscribers/' },
          { label: 'ChatGPT 订阅', href: '/zh-cn/guides/chatgpt-codex-subscribers/' },
          { label: '多机 Runner', href: '/zh-cn/guides/multi-machine-linux-vps-runners/' },
          { label: '本地隐私', href: '/zh-cn/guides/privacy-local-first-developers/' },
        ] },
        { title: '开源社区', links: [
          { label: 'GitHub', href: `${repo}` },
          { label: '讨论区', href: `${repo}/discussions` },
          { label: '问题反馈', href: `${repo}/issues` },
          { label: '安全', href: `${repo}/blob/main/SECURITY.md` },
          { label: 'Apache-2.0', href: `${repo}/blob/main/LICENSE` },
        ] },
      ],
    },
  },
  en: {
    htmlLang: 'en',
    home: '/',
    docs: '/docs/intro/',
    installHref: '/docs/install/',
    firstTask: '/docs/first-task/',
    other: { href: '/zh-cn/', label: '中文', name: '简体中文' },
    skipToContent: 'Skip to content',
    navLabel: 'Primary navigation',
    footerNavLabel: 'Footer navigation',
    title: 'Cairn: an agent harness that gets better at your work',
    description:
      'Cairn is an open-source (Apache-2.0) desktop agent harness for macOS, Windows and Linux, also self-hostable: agents run on your own hardware with your own subscriptions, and what you correct, the mistakes that repeat and the runs that fail become what the next attempt knows.',
    nav: {
      docs: 'Docs',
      github: 'GitHub',
      how: 'How it works',
      why: 'Capabilities',
      install: 'Install',
      theme: 'Toggle dark theme',
      themeToDark: 'Switch to dark theme',
      themeToLight: 'Switch to light theme',
      cta: 'Download',
    },
    eyebrow: 'Open source Apache-2.0 · macOS / Windows / Linux',
    h1: ['Better at your work,', 'better at working with you'],
    lede: 'Cairn runs your agents on your own computers, on the subscriptions you already pay for. Correct it once and it remembers. Correct the same mistake twice and it offers to add a check to your repo. When a run fails, the retry starts with what went wrong.',
    start: 'Download desktop app',
    installDocs: 'Install & server docs',
    copy: 'Copy',
    copied: 'Copied',
    compounds: {
      eyebrow: 'The loop',
      title: 'How Cairn compounds',
      lede: 'Every correction, repeat mistake and failure settles into what the next run knows.',
      stages: [
        {
          num: '01',
          title: 'Correct once → becomes memory',
          body: 'Say it once and it brings it back the next time the work touches it.',
          card: { label: 'Memory', text: '“Stream big exports; never load the table into memory”' },
        },
        {
          num: '02',
          title: 'Correct twice → proposes a repo check',
          body: 'The second time, it points at the saved rule and offers to add a repository check — only with your yes.',
          card: { label: '2nd correction, same mistake', action: '+ Propose a repo-check task', wait: 'Awaiting your call' },
        },
        {
          num: '03',
          title: 'A failure → feeds the retry',
          body: 'A failed run writes its lesson into the context of the next attempt.',
          card: { label: 'Round-1 failure injected', ok: 'Round-2 tests green' },
        },
      ],
    },
    points: {
      title: 'Why Cairn',
      items: [
        {
          title: 'Remembers what you correct',
          claim: 'memory',
          body: 'Tell it once to stream big exports instead of loading them into memory, and it brings that back the next time it matters. A failed run writes its lessons into the retry.',
        },
        {
          title: 'A repeat mistake becomes a check',
          claim: 'repeat-check',
          body: 'Correct the same thing a second time and the Coordinator points at the rule it saved and offers to add a repository check as a task. Nothing is installed until you say yes.',
        },
        {
          title: 'On your machines, with your subscriptions',
          claim: 'own-machines',
          body: 'One Runner per computer and every task in its own git worktree, on the ChatGPT / Codex, Claude Code or API key you already have. Cairn resells no compute.',
        },
        {
          title: 'Nothing irreversible without your yes',
          claim: 'irreversible-approval',
          body: 'Before it merges, sends, deletes or changes a credential, it stops and waits for you.',
        },
      ],
    },
    viz: {
      memory: { label: 'Memory', text: 'Stream big exports; never load the table into memory', badge: 'Auto-recalled' },
      check: { label: 'Second correction, same mistake', action: 'Add a repository check', wait: 'Waits for your yes' },
      machines: [
        { name: 'MacBook Pro', state: 'online' },
        { name: 'Mac mini', state: 'online' },
        { name: 'Linux VPS', state: 'online' },
      ],
      providers: ['ChatGPT / Codex', 'Claude Code', 'API key'],
      markup: 'No compute markup',
      approval: { ask: 'Merge into main?', no: 'Not yet', yes: 'Approve', ops: ['Delete branch', 'Send external message'] },
    },
    fit: {
      title: 'Who it is for',
      yesTitle: 'It fits you if you',
      yes: [
        'write code, or work next to it every day, and want the research, edits and tests done for you while you keep the final say;',
        'have a Mac, desktop, home server or VPS that stays on, and want to check in from a laptop or phone;',
        'already pay for ChatGPT / Claude Code or hold API keys, and would rather use them than pay for another cloud;',
        'want your code, mail and secrets to stay on your own machines.',
      ],
      noTitle: 'It is not the right fit if you want',
      no: [
        { text: 'a shared multiplayer team workspace with channels, roles, and pooled billing', alt: 'Amp Spaces', href: 'https://ampcode.com/docs/spaces' },
        { text: 'only a thin GUI wrapper where you micromanage every single CLI prompt', alt: 'T3 Code', href: 'https://github.com/pingdotgg/t3code' },
        { text: 'an assistant living entirely inside Telegram or WhatsApp chats', alt: 'OpenClaw', href: 'https://github.com/openclaw/openclaw' },
        { text: 'today, a zero-install hosted SaaS managed on vendor clouds', alt: null, href: null },
      ],
      altPrefix: 'Try',
    },
    selling: {
      title: '“Wait, what are you selling?”',
      body: 'Nothing, for now. All of it is Apache-2.0 with no paid tier. A hosted Cairn Cloud may come later for convenience, and running it yourself stays complete and free.',
      stats: [
        ['Apache-2.0', 'fully open source'],
        ['0', 'compute markup'],
        ['100%', 'local source'],
      ],
    },
    install: {
      title: 'Download the app, ship your first task in minutes',
      lede: 'The macOS, Windows, and Linux desktop apps bundle the local server and runner — no Node.js or terminal setup needed. Headless servers can still self-host from source or Docker.',
      tabs: ['Desktop app', 'Multi-machine Runner'],
      platforms: [
        { name: 'macOS', note: 'Apple Silicon & Intel' },
        { name: 'Windows', note: 'Desktop installer' },
        { name: 'Linux', note: 'Desktop installer' },
      ],
      steps: [
        {
          title: 'Let your agent install it (or run one command)',
          body: 'Hand https://cairne.org/install.sh to Claude Code / Codex / Cursor, or run the command below on macOS (verifies SHA-256 and clears quarantine to avoid the Gatekeeper popup). Direct DMG and Windows ZIP downloads are also available:',
          code: 'curl -fsSL https://cairne.org/install.sh | sh',
        },
        {
          title: 'Connect your subscriptions',
          body: 'Open Connect models inside the app, authorize ChatGPT via browser device code (no external Codex CLI needed), link Claude Code, or add your own API key.',
          code: null,
        },
        {
          title: 'Pick a local project and ask away',
          body: 'Point Cairn at a folder on disk and describe your first goal. Attach extra always-on machines later with one CLI node:',
          code: 'curl -fsSL https://<your-cairn-server>/install-runner.sh | sh\ncairn start --server https://<your-cairn-server>',
        },
      ],
      more: 'Download desktop app',
      first: 'Install & server docs',
    },
    footer: {
      tagline: 'Cairn is built with Cairn.',
      cols: [
        { title: 'Start', links: [
          { label: 'Docs', href: '/docs/intro/' },
          { label: 'Install guide', href: '/docs/install/' },
          { label: 'First task', href: '/docs/first-task/' },
          { label: 'FAQ', href: '/docs/faq/' },
        ] },
        { title: 'Guides', links: [
          { label: 'Claude Code subscription', href: '/guides/claude-code-subscribers/' },
          { label: 'ChatGPT subscription', href: '/guides/chatgpt-codex-subscribers/' },
          { label: 'Multi-machine Runners', href: '/guides/multi-machine-linux-vps-runners/' },
          { label: 'Local-first privacy', href: '/guides/privacy-local-first-developers/' },
        ] },
        { title: 'Community', links: [
          { label: 'GitHub', href: `${repo}` },
          { label: 'Discussions', href: `${repo}/discussions` },
          { label: 'Issues', href: `${repo}/issues` },
          { label: 'Security', href: `${repo}/blob/main/SECURITY.md` },
          { label: 'Apache-2.0', href: `${repo}/blob/main/LICENSE` },
        ] },
      ],
    },
  },
} as const;
