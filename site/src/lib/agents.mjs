import { brandImages } from './site-icons.mjs';
import { computer, tick } from './pen.mjs';

export const AGENTS = [
  { id: 'claude', name: 'Claude Code', site: 'https://claude.com/product/claude-code' },
  { id: 'codex', name: 'Codex', site: 'https://openai.com/codex/' },
  { id: 'opencode', name: 'OpenCode', site: 'https://opencode.ai/' },
  { id: 'pi', name: 'Pi', site: 'https://pi.dev/' },
  { id: 'devin', name: 'Devin', site: 'https://devin.ai/' },
  { id: 'antigravity', name: 'Antigravity', site: 'https://antigravity.google/' },
  { id: 'cursor', name: 'Cursor', site: 'https://cursor.com/' },
  { id: 'kimi', name: 'Kimi Code', site: 'https://www.kimi.com/code' },
  { id: 'qwen', name: 'Qwen Code', site: 'https://qwen.ai/qwencode' },
  { id: 'grok', name: 'Grok Build', site: 'https://x.ai/cli' },
  { id: 'qoder', name: 'Qoder CLI', site: 'https://qoder.com/cli' },
  { id: 'codebuddy', name: 'CodeBuddy Code', site: 'https://www.codebuddy.ai/cli' },
  { id: 'factory', name: 'Factory Droid', site: 'https://factory.ai/product/cli' },
  { id: 'muse', name: 'Muse Code', site: 'https://dev.meta.ai/docs/muse-code' },
  { id: 'dsh', name: 'DeepSeek Harness', site: 'https://github.com/deepseek-ai/deepseek-harness' },
];

export const COMMUNITY_AGENTS = [
  { id: 'minimax-code', name: 'MiniMax Code', site: 'https://agent.minimax.io/' },
  { id: 'vibe', name: 'Mistral Vibe', site: 'https://mistral.ai/products/vibe' },
  { id: 'dim', name: 'Dim', site: 'https://dimagent.cn/' },
  { id: 'bub', name: 'Bub', site: 'https://bub.build/' },
  { id: 'fx', name: 'fx', site: 'https://fx.sh/' },
  { id: 'oi', name: 'oi', site: 'https://github.com/egoist/oi' },
];

export const CAIRN_SCREEN = computer(AGENTS.length + 1);

export function renderAgents() {
  const seats = AGENTS.map(
    ({ id, name, site }, i) =>
      `<li data-name="${name}"><a href="${site}" target="_blank" rel="noopener"><span class="monitor">${computer(i + 1)}<svg aria-hidden="true" class="agent" viewBox="0 0 24 24">${brandImages(id)}</svg><svg class="meter" viewBox="0 0 66 5" aria-hidden="true"><path class="work-line" pathLength="1" d="M2 3Q34 1 64 2"/></svg>${tick(i + 1)}</span>${name}</a></li>`,
  ).join('');
  return `<ul id="catalog">${seats}</ul>`;
}

export function renderCommunity(zh) {
  const names = COMMUNITY_AGENTS.map(
    ({ name, site }) => `<a href="${site}" target="_blank" rel="noopener">${name}</a>`,
  ).join(zh ? '、' : ', ');
  return zh ? `还有社区适配：${names}。` : `Community adapters: ${names}. `;
}
