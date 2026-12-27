import { computer, tick } from './pen.mjs';

export const AGENTS = [
  { id: 'claude', name: 'Claude Code', icon: 'claude-acp', site: 'https://claude.com/product/claude-code' },
  { id: 'codex', name: 'Codex', icon: 'codex-acp', site: 'https://openai.com/codex/' },
  { id: 'opencode', name: 'OpenCode', icon: 'opencode', site: 'https://opencode.ai/' },
  { id: 'pi', name: 'Pi', icon: 'pi-acp', site: 'https://pi.dev/' },
  { id: 'devin', name: 'Devin', icon: 'devin', site: 'https://devin.ai/' },
  { id: 'antigravity', name: 'Antigravity', icon: 'antigravity-acp', site: 'https://antigravity.google/' },
  { id: 'cursor', name: 'Cursor', icon: 'cursor', site: 'https://cursor.com/' },
  { id: 'kimi', name: 'Kimi Code', icon: 'kimi-code', site: 'https://www.kimi.com/code' },
  { id: 'qwen', name: 'Qwen Code', icon: 'qwen-code', site: 'https://qwen.ai/qwencode' },
  { id: 'grok', name: 'Grok Build', icon: 'grok-build', site: 'https://x.ai/cli' },
  { id: 'qoder', name: 'Qoder CLI', icon: 'qoder', site: 'https://qoder.com/cli' },
  { id: 'codebuddy', name: 'CodeBuddy Code', icon: 'codebuddy-code', site: 'https://www.codebuddy.ai/cli' },
  { id: 'factory', name: 'Factory Droid', icon: 'factory-droid', site: 'https://factory.ai/product/cli' },
  { id: 'muse', name: 'Muse Code', icon: 'muse-code', site: 'https://dev.meta.ai/docs/muse-code' },
  { id: 'dsh', name: 'DeepSeek Harness', icon: 'dsh', site: 'https://github.com/deepseek-ai/deepseek-harness' },
  { id: 'bottega', name: 'Bottega', icon: 'bottega', site: 'https://github.com/botiverse/bottega' },
];

export const COMMUNITY_AGENTS = [
  { id: 'minimax-code', name: 'MiniMax Code', site: 'https://agent.minimax.io/' },
  { id: 'vibe', name: 'Mistral Vibe', site: 'https://mistral.ai/products/vibe' },
  { id: 'dim', name: 'Dim', site: 'https://dimagent.cn/' },
  { id: 'morph', name: 'Morph', site: 'https://github.com/quailyquaily/mistermorph' },
  { id: 'cybion', name: 'Cybion', site: 'https://cybion.ntnl.io/' },
  { id: 'bub', name: 'Bub', site: 'https://bub.build/' },
  { id: 'fx', name: 'fx', site: 'https://fx.sh/' },
  { id: 'oi', name: 'oi', site: 'https://github.com/egoist/oi' },
];

export const CAIRN_SCREEN = computer(AGENTS.length + 1);

export function renderAgents() {
  const seats = AGENTS.map(
    ({ name, icon, site }, i) =>
      `<li data-name="${name}"><a href="${site}" target="_blank" rel="noopener"><span class="monitor">${computer(i + 1)}<svg aria-hidden="true" class="agent" viewBox="0 0 24 24"><use href="#a-${icon}"/></svg>${tick(i + 1)}</span>${name}</a></li>`,
  ).join('');
  return `<ul id="catalog">${seats}</ul>`;
}

export function renderCommunity(zh) {
  const names = COMMUNITY_AGENTS.map(
    ({ name, site }) => `<a href="${site}" target="_blank" rel="noopener">${name}</a>`,
  ).join(zh ? '、' : ', ');
  return zh ? `还有社区适配：${names}。` : `Community adapters: ${names}. `;
}
