export const AGENTS = [
  { id: 'claude', name: 'Claude Code', icon: 'claude-acp' },
  { id: 'codex', name: 'Codex', icon: 'codex-acp' },
  { id: 'opencode', name: 'OpenCode', icon: 'opencode' },
  { id: 'pi', name: 'Pi', icon: 'pi-acp' },
  { id: 'devin', name: 'Devin', icon: 'devin' },
  { id: 'antigravity', name: 'Antigravity', icon: 'antigravity-acp' },
  { id: 'cursor', name: 'Cursor', icon: 'cursor' },
  { id: 'kimi', name: 'Kimi Code', icon: 'kimi-code' },
  { id: 'qwen', name: 'Qwen Code', icon: 'qwen-code' },
  { id: 'grok', name: 'Grok Build', icon: 'grok-build' },
  { id: 'qoder', name: 'Qoder CLI', icon: 'qoder' },
  { id: 'codebuddy', name: 'CodeBuddy Code', icon: 'codebuddy-code' },
  { id: 'factory', name: 'Factory Droid', icon: 'factory-droid' },
  { id: 'muse', name: 'Muse Code', icon: 'muse-code' },
  { id: 'dsh', name: 'DeepSeek Harness', icon: 'dsh' },
  { id: 'bottega', name: 'Bottega', icon: 'bottega' },
];

export const COMMUNITY_AGENTS = [
  { id: 'minimax-code', name: 'MiniMax Code' },
  { id: 'vibe', name: 'Mistral Vibe' },
  { id: 'dim', name: 'Dim' },
  { id: 'morph', name: 'Morph' },
  { id: 'cybion', name: 'Cybion' },
  { id: 'bub', name: 'Bub' },
  { id: 'fx', name: 'fx' },
  { id: 'oi', name: 'oi' },
];

export const MONITOR =
  '<svg class="case" viewBox="0 0 26 21" shape-rendering="crispEdges" aria-hidden="true"><path class="shell" d="M1 0h24v1h1v15h-1v1H1v-1H0V1h1zM10 17h6v2h-6z"/><path class="glass" d="M2 2h22v12H2z"/><path class="led" d="M22 15h2v1h-2z"/><path class="foot" d="M6 19h14v2H6z"/><path class="typing" d="M4 10h7v1H4zM12 10h4v1h-4zM4 12h4v1H4z"/></svg>';
const TICK =
  '<svg class="tick" viewBox="0 0 9 9" shape-rendering="crispEdges" aria-hidden="true"><path class="tile" d="M1 0h7v1h1v7H8v1H1V8H0V1h1z"/><path class="stroke" d="M2 4h1v1h1v1h1V5h1V4h1V3h1v1H7v1H6v1H5v1H4V6H3V5H2z"/></svg>';

export function renderAgents() {
  const seats = AGENTS.map(
    ({ name, icon }) =>
      `<li data-name="${name}"><button type="button"><span class="monitor">${MONITOR}<svg aria-hidden="true" class="agent" viewBox="0 0 24 24"><use href="#a-${icon}"/></svg>${TICK}</span>${name}</button></li>`,
  ).join('');
  return `<ul id="catalog">${seats}</ul>`;
}

export function renderCommunity(zh) {
  const names = COMMUNITY_AGENTS.map(({ name }) => name).join(zh ? '、' : ', ');
  return zh ? `还有社区适配：${names}。` : `Community adapters: ${names}. `;
}
