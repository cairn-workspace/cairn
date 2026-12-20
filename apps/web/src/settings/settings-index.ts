import type { SettingsSectionId } from './settings-href.js';

export interface SettingsRowEntry {
  section: SettingsSectionId;
  label: string;
  keywords?: string[];
}

export const SETTINGS_ROW_INDEX: SettingsRowEntry[] = [
  { section: 'account', label: '语言', keywords: ['language', 'locale', 'zh', 'en'] },
  {
    section: 'account',
    label: '推送通知',
    keywords: ['notification', 'push', 'device', 'lock screen'],
  },
  {
    section: 'account',
    label: '颜色主题',
    keywords: ['theme', 'color', 'colour', 'dark', 'light', 'system', '深色', '浅色', '跟随系统'],
  },
  {
    section: 'routing',
    label: '添加服务商',
    keywords: [
      'claude',
      'anthropic',
      'openai',
      'chatgpt',
      'codex',
      'gemini',
      'antigravity',
      'devin',
      'codebuddy',
      'deepseek',
      'kimi',
      'qwen',
      'openrouter',
      'provider',
      'subscription',
      '订阅',
    ],
  },
  {
    section: 'routing',
    label: '服务商',
    keywords: ['claude', 'anthropic', 'openai', 'model', 'routing', 'provider', 'quota', '模型'],
  },
  {
    section: 'routing',
    label: '模型',
    keywords: ['coordinator', 'effort', 'thinking', 'claude', '思考强度', '默认模型'],
  },
  {
    section: 'machines',
    label: '已接入的执行机',
    keywords: ['runner', 'machine', 'computer', 'mac', 'linux', 'ssh', 'tailscale'],
  },
  {
    section: 'machines',
    label: '添加执行机',
    keywords: ['runner', 'tailscale', 'enroll', 'cli', 'pair', '添加电脑'],
  },
  {
    section: 'machines',
    label: '主机连接',
    keywords: ['host', 'desktop', 'resident', 'tray', 'url'],
  },
  { section: 'skills', label: '技能', keywords: ['skill', 'skills', 'workflow', '技能'] },
  {
    section: 'skills',
    label: '搜索技能',
    keywords: ['skill', 'search', 'filter', 'github', 'import'],
  },
  {
    section: 'skills',
    label: '新建技能',
    keywords: ['skill', 'create', 'import', 'local'],
  },
  {
    section: 'mcp',
    label: '已接入',
    keywords: ['mcp', 'connected', 'connector', 'gmail', 'outlook', 'imap', 'qq'],
  },
  {
    section: 'mcp',
    label: '可接入',
    keywords: ['mcp', 'catalog', 'mail', 'email', 'slack', 'github', 'notion'],
  },
  {
    section: 'mcp',
    label: '自定义 MCP',
    keywords: ['mcp', 'custom', 'local', 'stdio', 'command', 'config'],
  },
  {
    section: 'secrets',
    label: '密钥与环境变量',
    keywords: ['secret', 'env', 'environment', 'token', 'variable', '环境变量'],
  },
  {
    section: 'secrets',
    label: '批量添加',
    keywords: ['secret', 'env', 'bulk', 'import', 'dotenv'],
  },
  {
    section: 'secrets',
    label: '转为机密',
    keywords: ['secret', 'mask', 'encrypt', '机密'],
  },
  {
    section: 'secrets',
    label: '锁屏自动解锁',
    keywords: ['keychain', 'macos', 'unlock', 'lock', 'password', '钥匙串', '锁屏'],
  },
  {
    section: 'remote',
    label: '登录密码',
    keywords: ['password', 'remote', 'sign in', 'login', '登录密码'],
  },
  {
    section: 'remote',
    label: '账号登录',
    keywords: ['clerk', 'account', 'oauth', 'sign in'],
  },
  {
    section: 'remote',
    label: '远程访问',
    keywords: ['remote', 'tailscale', 'pair', 'qr', 'phone', '配对', '二维码'],
  },
  {
    section: 'im',
    label: '聊天应用',
    keywords: ['im', 'chat', 'messaging', 'bot', 'channel', 'pairing', '聊天', '配对'],
  },
  {
    section: 'im',
    label: '连接 Slack',
    keywords: ['slack', 'im', 'channel', 'bot'],
  },
  {
    section: 'im',
    label: '连接微信',
    keywords: ['wechat', 'weixin', 'qr', 'im', '微信'],
  },
];
