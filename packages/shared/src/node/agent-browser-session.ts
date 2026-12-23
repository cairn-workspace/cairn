import { createHash } from 'node:crypto';

/** The agent-browser session (`--session` and its `<name>.stream` port file) a browser scope drives. */
export function agentBrowserSessionName(session: string): string {
  return `cairn-${createHash('sha256').update(session).digest('hex').slice(0, 10)}`;
}

/** The browser scope a computer's screen scope key (`browser:<chief>`) stands for. */
export function agentBrowserScopeOfScreen(scopeKey: string): string {
  return scopeKey.startsWith('browser:') ? `chief:${scopeKey.slice('browser:'.length)}` : scopeKey;
}

/** The agent-browser session behind a `browser` computer, as its runner names it in `capabilities.openBrowsers`. */
export function agentBrowserSessionOfScreen(scopeKey: string): string {
  return agentBrowserSessionName(agentBrowserScopeOfScreen(scopeKey));
}

export function workerBrowserScopeKey(sessionId: string): string {
  return `browser:worker-${sessionId}`;
}
