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

export const MONITOR =
  '<svg class="case" viewBox="0 0 26 21" shape-rendering="crispEdges" aria-hidden="true"><path class="shell" d="M1 0h24v1h1v15h-1v1H1v-1H0V1h1zM10 17h6v2h-6z"/><path class="glass" d="M2 2h22v12H2z"/><path class="led" d="M22 15h2v1h-2z"/><path class="foot" d="M6 19h14v2H6z"/><path class="typing" d="M4 10h7v1H4zM12 10h4v1h-4zM4 12h4v1H4z"/></svg>';
const TICK =
  '<svg class="tick" viewBox="0 0 9 9" shape-rendering="crispEdges" aria-hidden="true"><path class="tile" d="M1 0h7v1h1v7H8v1H1V8H0V1h1z"/><path class="stroke" d="M2 4h1v1h1v1h1V5h1V4h1V3h1v1H7v1H6v1H5v1H4V6H3V5H2z"/></svg>';

export function renderAgents() {
  const seats = AGENTS.map(
    ({ name, icon, site }) =>
      `<li data-name="${name}"><a href="${site}" target="_blank" rel="noopener"><span class="monitor">${MONITOR}<svg aria-hidden="true" class="agent" viewBox="0 0 24 24"><use href="#a-${icon}"/></svg>${TICK}</span>${name}</a></li>`,
  ).join('');
  return `<ul id="catalog">${seats}</ul>`;
}

export function renderCommunity(zh) {
  const names = COMMUNITY_AGENTS.map(
    ({ name, site }) => `<a href="${site}" target="_blank" rel="noopener">${name}</a>`,
  ).join(zh ? '、' : ', ');
  return zh ? `还有社区适配：${names}。` : `Community adapters: ${names}. `;
}
