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

export function renderAgents(zh) {
  const tiles = AGENTS.map(
    ({ name, icon }) =>
      `<li data-name="${name}"><svg aria-hidden="true" class="agent"><use href="#a-${icon}"/></svg>${name}</li>`,
  ).join('');
  const community = COMMUNITY_AGENTS.map(({ name }) => name).join(zh ? '、' : ', ');
  const summary = zh
    ? `另有 ${COMMUNITY_AGENTS.length} 个社区适配`
    : `${COMMUNITY_AGENTS.length} more community adapters`;
  return `<ul id="catalog">${tiles}</ul><details class="community"><summary>${summary}<svg class="i down" viewBox="0 0 24 24" stroke="currentColor" fill="none" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 9 6 6 6-6"/></svg></summary><p>${community}</p></details>`;
}
