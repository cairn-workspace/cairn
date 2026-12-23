import { modelSourceVendor } from '@cairn/shared';
import type { Page, Route } from '@playwright/test';
import { AGENT, mockLive, THREAD } from './chief-home-mock';
import {
  type Account,
  type AccountsServer,
  accountsRoutes,
  accountsServer,
  NOW,
  type Slot,
} from './runner-accounts-fixture';

// Production's providers on 2026-12-19 (c6b66948e), with emails and hostnames replaced: Claude on tw-dev; Codex on
// tw-dev and the MacBook; Antigravity on all three runners; Devin signed out on the mini; OpenCode signed in on tw-dev
// and out on the MacBook; CodeBuddy on two runners; empty Codex, xAI and Copilot slots on the Coordinator; the MacBook's
// ACP catalog lists 豆包, and `doubao` says whether the MacBook also holds a signed-in 豆包 account; one OpenCode Go key.

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const iso = (ms: number) => new Date(ms).toISOString();
const win = (id: string, usedPercent: number, resetsIn: number, durationMs: number, scope?: string) => ({
  name: id,
  id,
  usedPercent,
  resetsAt: iso(NOW + resetsIn),
  durationMs,
  scope: scope === undefined ? { kind: 'account' as const } : { kind: 'models' as const, name: scope },
});
const acct = (a: Omit<Account, 'paused'>): Account => ({ paused: false, ...a });
const slot = (...accounts: Account[]): Slot => ({ activeAccountId: accounts[0]?.id ?? null, accounts });
const empty = (): Slot => ({ activeAccountId: null, accounts: [] });

const antigravity = (id: string, email: string, weekly: number, state: Account['state'] = 'signed-in') =>
  acct({
    id,
    label: 'Antigravity',
    identity: email,
    plan: 'Google AI Ultra',
    state,
    ...(state === 'limited' ? { limitedUntil: NOW + 2 * DAY } : {}),
    usage: {
      updatedAt: NOW - 60_000,
      windows: [
        win('gemini-weekly', weekly, 3 * DAY, 7 * DAY, 'Gemini Models'),
        win('gemini-5h', 0, 4 * HOUR, 5 * HOUR, 'Gemini Models'),
        win('3p-weekly', state === 'limited' ? 100 : 50, 3 * DAY, 7 * DAY, 'Claude and GPT models'),
        win('3p-5h', 0, 4 * HOUR, 5 * HOUR, 'Claude and GPT models'),
      ],
    },
  });
const codex = (id: string) =>
  acct({
    id,
    label: 'owner@gmail.com',
    identity: 'owner@gmail.com',
    plan: 'plus',
    state: 'signed-in',
    usage: {
      updatedAt: NOW - 60_000,
      windows: [win('codex:primary', 0, 5 * HOUR, 5 * HOUR), win('codex:secondary', 48, 4 * DAY, 7 * DAY)],
    },
  });
const opencode = (id: string, state: Account['state']) =>
  acct({ id, label: 'owner@example.com', identity: 'owner@example.com', plan: 'OpenCode Console', state });
const codebuddy = (id: string) => acct({ id, label: 'CodeBuddy', identity: 'owner', state: 'signed-in' });

export const MINI_ID = 'm-mini';
export const TW_DEV_ID = 'm-tw-dev';
export const MACBOOK_ID = 'm-macbook';

export const PROD_SOURCES = [{"runtime": "pi", "provider": "opencode-go", "providerLabel": "OpenCode Go", "installed": true, "runnable": true, "hostname": "tw-dev", "models": [{"id": "claude-haiku-5-5", "name": "Claude Haiku 5.5"}, {"id": "deepseek-v4.1-flash", "name": "DeepSeek V4.1 Flash 1017", "thinkingLevels": ["low", "high", "max"], "thinkingDefault": "high"}, {"id": "iceman-contributor-free", "name": "Iceman Contributor Free", "thinkingLevels": ["off", "minimal", "low", "medium", "high"], "thinkingDefault": "medium"}]}, {"runtime": "antigravity", "installed": true, "runnable": true, "machineId": "m-mini", "hostname": "mac-mini.local", "models": [{"id": "gemini-4-neon", "name": "Gemini Neon", "thinkingLevels": ["low", "medium", "high", "xhigh"], "slot": "builtin"}, {"id": "gemini-4-carbon", "name": "Gemini Carbon", "thinkingLevels": ["low", "medium", "high"], "slot": "builtin"}, {"id": "gemini-helium", "name": "Gemini Helium", "thinkingLevels": ["low", "medium", "high", "xhigh"], "slot": "builtin"}, {"id": "gemini-4-hydrogen", "name": "Gemini Hydrogen", "thinkingLevels": ["low", "medium", "high", "xhigh"], "slot": "builtin"}, {"id": "gemini-pro-orchestrator-neon", "name": "Orchestrator (Neon)", "slot": "builtin"}, {"id": "gemini-pro-orchestrator", "name": "Orchestrator (Carbon)", "slot": "builtin"}, {"id": "claude-opus-5-5", "name": "Claude Opus 5.5", "thinkingLevels": ["low", "medium", "high"], "slot": "builtin"}, {"id": "claude-sonnet-5-5", "name": "Claude Sonnet 5.5", "thinkingLevels": ["low", "medium", "high"], "slot": "builtin"}]}, {"runtime": "antigravity", "installed": true, "runnable": true, "machineId": "m-tw-dev", "hostname": "tw-dev", "models": [{"id": "gemini-4-neon", "name": "Gemini Neon", "thinkingLevels": ["low", "medium", "high", "xhigh"], "slot": "builtin"}, {"id": "gemini-4-carbon", "name": "Gemini Carbon", "thinkingLevels": ["low", "medium", "high"], "slot": "builtin"}, {"id": "gemini-helium", "name": "Gemini Helium", "thinkingLevels": ["low", "medium", "high", "xhigh"], "slot": "builtin"}, {"id": "gemini-4-hydrogen", "name": "Gemini Hydrogen", "thinkingLevels": ["low", "medium", "high", "xhigh"], "slot": "builtin"}, {"id": "gemini-pro-orchestrator-neon", "name": "Orchestrator (Neon)", "slot": "builtin"}, {"id": "gemini-pro-orchestrator", "name": "Orchestrator (Carbon)", "slot": "builtin"}, {"id": "claude-opus-5-5", "name": "Claude Opus 5.5", "thinkingLevels": ["low", "medium", "high"], "slot": "builtin"}, {"id": "claude-sonnet-5-5", "name": "Claude Sonnet 5.5", "thinkingLevels": ["low", "medium", "high"], "slot": "builtin"}]}, {"runtime": "antigravity", "installed": true, "runnable": true, "machineId": "m-macbook", "hostname": "macbook.local", "models": [{"id": "gemini-4-neon", "name": "Gemini Neon", "thinkingLevels": ["low", "medium", "high", "xhigh"], "slot": "builtin"}, {"id": "gemini-4-carbon", "name": "Gemini Carbon", "thinkingLevels": ["low", "medium", "high"], "slot": "builtin"}, {"id": "gemini-helium", "name": "Gemini Helium", "thinkingLevels": ["low", "medium", "high", "xhigh"], "slot": "builtin"}, {"id": "gemini-4-hydrogen", "name": "Gemini Hydrogen", "thinkingLevels": ["low", "medium", "high", "xhigh"], "slot": "builtin"}, {"id": "gemini-pro-orchestrator-neon", "name": "Orchestrator (Neon)", "slot": "builtin"}, {"id": "gemini-pro-orchestrator", "name": "Orchestrator (Carbon)", "slot": "builtin"}, {"id": "claude-opus-5-5", "name": "Claude Opus 5.5", "thinkingLevels": ["low", "medium", "high"], "slot": "builtin"}, {"id": "claude-sonnet-5-5", "name": "Claude Sonnet 5.5", "thinkingLevels": ["low", "medium", "high"], "slot": "builtin"}]}, {"runtime": "claude-code", "provider": "claude", "providerLabel": "Claude Code", "installed": true, "runnable": true, "machineId": "m-tw-dev", "hostname": "tw-dev", "models": [{"id": "claude-opus-5-5", "name": "Claude Opus 5.5", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"]}, {"id": "claude-sonnet-5-5", "name": "Claude Sonnet 5.5", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"]}, {"id": "claude-haiku-5-5", "name": "Claude Haiku 5.5", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"]}, {"id": "claude-fable-5-1", "name": "Fable 5.1", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"]}, {"id": "claude-haiku-4-5-20251001", "name": "Haiku 4.5"}, {"id": "claude-sonnet-5", "name": "Sonnet 5", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"]}, {"id": "claude-opus-5", "name": "Opus 5", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"]}, {"id": "claude-fable-5", "name": "Fable 5", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"]}, {"id": "claude-opus-4-8", "name": "Opus 4.8", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"]}, {"id": "claude-opus-4-7", "name": "Opus 4.7", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"]}, {"id": "claude-opus-4-6", "name": "Opus 4.6", "thinkingLevels": ["low", "medium", "high", "max"]}]}, {"runtime": "codex", "provider": "codex", "providerLabel": "Codex", "installed": true, "runnable": true, "machineId": "m-tw-dev", "hostname": "tw-dev", "models": [{"id": "gpt-6.3-astra", "name": "GPT-6.3-Astra", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"]}, {"id": "gpt-6.2-astra", "name": "GPT-6.2-Astra", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"]}, {"id": "gpt-6.2-sol", "name": "GPT-6.2-Sol", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"]}, {"id": "gpt-6.1-terra", "name": "GPT-6.1 Terra", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"]}, {"id": "gpt-6.1-sol", "name": "GPT-6.1-Sol", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"]}, {"id": "gpt-6-astra", "name": "GPT-6-Astra", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"]}, {"id": "gpt-6-sol", "name": "GPT-6-Sol", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"]}, {"id": "gpt-6-luna", "name": "GPT-6-Luna", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"]}, {"id": "gpt-5.6-luna", "name": "GPT-5.6-Luna", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"]}]}, {"runtime": "opencode", "provider": "opencode", "providerLabel": "OpenCode", "installed": true, "runnable": true, "machineId": "m-tw-dev", "hostname": "tw-dev", "models": [{"id": "opencode-go/beam-contributor", "name": "Beam Contributor", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"]}, {"id": "opencode-go/claude-haiku-5-5", "name": "Claude Haiku 5.5", "thinkingLevels": ["off", "low", "medium", "high", "xhigh", "max"]}, {"id": "opencode-go/deepseek-v4-pro", "name": "DeepSeek V4 Pro", "thinkingLevels": ["high", "max"]}, {"id": "opencode-go/deepseek-v4.1-flash", "name": "DeepSeek V4.1 Flash 1214", "thinkingLevels": ["low", "high", "max"]}, {"id": "opencode-go/deepseek-v4.1-flash-fast", "name": "DeepSeek V4.1 Flash 1214 Fast", "thinkingLevels": ["low", "high", "max"]}, {"id": "opencode-go/gemini-4-argon", "name": "Gemini 4 Argon", "thinkingLevels": ["low", "medium", "high"]}, {"id": "opencode-go/glm-5.3", "name": "GLM-5.3", "thinkingLevels": ["low", "high", "max"]}, {"id": "opencode-go/glm-5.3-flash", "name": "GLM-5.3-Flash", "thinkingLevels": ["low", "high", "max"]}, {"id": "opencode-go/glm-5.4", "name": "GLM-5.4", "thinkingLevels": ["low", "high", "max"]}, {"id": "opencode-go/gpt-5.6-luna", "name": "GPT-5.6 Luna", "thinkingLevels": ["off", "low", "medium", "high", "xhigh", "max"]}, {"id": "opencode-go/gpt-6-luna", "name": "GPT-6 Luna", "thinkingLevels": ["off", "low", "medium", "high", "xhigh", "max"]}, {"id": "opencode-go/grok-4.7", "name": "Grok 4.7", "thinkingLevels": ["low", "medium", "high", "xhigh"]}]}, {"runtime": "codebuddy", "provider": "codebuddy", "providerLabel": "CodeBuddy", "installed": true, "runnable": true, "machineId": "m-tw-dev", "hostname": "tw-dev", "models": [{"id": "hy4std", "name": "Hy4"}, {"id": "hy4flash-free", "name": "Hy4 flash Free"}, {"id": "hy4flash", "name": "Hy4 flash", "thinkingLevels": ["high"]}, {"id": "minimax-m4", "name": "MiniMax-M4"}, {"id": "minimax-m4-highspeed", "name": "MiniMax-M4-Highspeed"}, {"id": "deepseek-v4.1-flash", "name": "DeepSeek-V4.1-Flash"}, {"id": "glm-5.4", "name": "GLM-5.4"}, {"id": "glm-5.3", "name": "GLM-5.3"}, {"id": "glm-5.3-flash", "name": "GLM-5.3-Flash"}, {"id": "glm-5.3-flashx", "name": "GLM-5.3-FlashX"}, {"id": "glm-5.2", "name": "GLM-5.2"}, {"id": "space-bunny", "name": "Space-Bunny"}]}, {"runtime": "claude-code", "provider": "claude", "providerLabel": "Claude Code", "installed": true, "runnable": true, "machineId": "m-macbook", "hostname": "macbook.local", "models": [{"id": "claude-opus-5-5", "name": "Claude Opus 5.5", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"]}, {"id": "claude-sonnet-5-5", "name": "Claude Sonnet 5.5", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"]}, {"id": "claude-haiku-5-5", "name": "Claude Haiku 5.5", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"]}, {"id": "claude-fable-5-1", "name": "Fable 5.1", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"]}, {"id": "claude-haiku-4-5-20251001", "name": "Haiku 4.5"}, {"id": "claude-sonnet-5", "name": "Sonnet 5", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"]}, {"id": "claude-opus-5", "name": "Opus 5", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"]}, {"id": "claude-fable-5", "name": "Fable 5", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"]}, {"id": "claude-opus-4-8", "name": "Opus 4.8", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"]}, {"id": "claude-opus-4-7", "name": "Opus 4.7", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"]}, {"id": "claude-opus-4-6", "name": "Opus 4.6", "thinkingLevels": ["low", "medium", "high", "max"]}]}, {"runtime": "codex", "provider": "codex", "providerLabel": "Codex", "installed": true, "runnable": true, "machineId": "m-macbook", "hostname": "macbook.local", "models": [{"id": "gpt-6.3-astra", "name": "GPT-6.3-Astra", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"]}, {"id": "gpt-6.2-astra", "name": "GPT-6.2-Astra", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"]}, {"id": "gpt-6.2-sol", "name": "GPT-6.2-Sol", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"]}, {"id": "gpt-6.1-terra", "name": "GPT-6.1 Terra", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"]}, {"id": "gpt-6.1-sol", "name": "GPT-6.1-Sol", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"]}, {"id": "gpt-6-astra", "name": "GPT-6-Astra", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"]}, {"id": "gpt-6-sol", "name": "GPT-6-Sol", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"]}, {"id": "gpt-6-luna", "name": "GPT-6-Luna", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"]}, {"id": "gpt-5.6-luna", "name": "GPT-5.6-Luna", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"]}]}, {"runtime": "opencode", "provider": "opencode", "providerLabel": "OpenCode", "installed": true, "runnable": true, "machineId": "m-macbook", "hostname": "macbook.local", "models": [{"id": "deepseek/deepseek-flash", "name": "DeepSeek V4.1 Flash 1214", "thinkingLevels": ["off", "low", "high", "max"]}, {"id": "deepseek/deepseek-v4-pro", "name": "DeepSeek V4 Pro", "thinkingLevels": ["off", "low", "high", "max"]}, {"id": "github-copilot/auto", "name": "Auto"}, {"id": "minimax-cn/DeepSeek-Flash", "name": "DeepSeek V4.1 Flash 1214", "thinkingLevels": ["off"]}, {"id": "minimax-cn/MiniMax-M3", "name": "MiniMax-M3", "thinkingLevels": ["off"]}, {"id": "minimax-cn/MiniMax-M3.1-Flash", "name": "MiniMax-M3.1-Flash"}, {"id": "minimax-cn/MiniMax-M4", "name": "MiniMax-M4"}, {"id": "minimax-cn/MiniMax-M4-Highspeed", "name": "MiniMax-M4-Highspeed"}, {"id": "opencode-go/beam-contributor", "name": "Beam Contributor", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"]}, {"id": "opencode-go/claude-haiku-5-5", "name": "Claude Haiku 5.5", "thinkingLevels": ["off", "low", "medium", "high", "xhigh", "max"]}, {"id": "opencode-go/deepseek-v4-pro", "name": "DeepSeek V4 Pro", "thinkingLevels": ["high", "max"]}, {"id": "opencode-go/deepseek-v4.1-flash", "name": "DeepSeek V4.1 Flash 1214", "thinkingLevels": ["low", "high", "max"]}]}, {"runtime": "codebuddy", "provider": "codebuddy", "providerLabel": "CodeBuddy", "installed": true, "runnable": true, "machineId": "m-macbook", "hostname": "macbook.local", "models": [{"id": "hy4std", "name": "Hy4"}, {"id": "hy4flash-free", "name": "Hy4 flash Free", "thinkingLevels": ["high"]}, {"id": "hy4flash", "name": "Hy4 flash"}, {"id": "minimax-m4", "name": "MiniMax-M4"}, {"id": "minimax-m4-highspeed", "name": "MiniMax-M4-Highspeed"}, {"id": "deepseek-v4.1-flash", "name": "DeepSeek-V4.1-Flash"}, {"id": "glm-5.4", "name": "GLM-5.4"}, {"id": "glm-5.3", "name": "GLM-5.3"}, {"id": "glm-5.3-flash", "name": "GLM-5.3-Flash"}, {"id": "glm-5.3-flashx", "name": "GLM-5.3-FlashX"}, {"id": "glm-5.2", "name": "GLM-5.2"}, {"id": "space-bunny", "name": "Space-Bunny"}]}, {"runtime": "acp", "provider": "acp:doubao", "providerLabel": "豆包 (Doubao)", "installed": true, "runnable": true, "machineId": "m-macbook", "hostname": "macbook.local", "models": [{"id": "9", "name": "Auto", "thinkingLevels": ["low", "medium", "high"], "thinkingDefault": "medium"}, {"id": "seed-2-2-preview", "name": "豆包 2.2 Turbo", "thinkingLevels": ["low", "medium", "high"], "thinkingDefault": "high"}, {"id": "person-deepseek-v4-1-flash-261017", "name": "DeepSeek V4.1 Flash", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"], "thinkingDefault": "high"}, {"id": "seed-lite-7b", "name": "豆包 2.1 Lite", "thinkingLevels": ["low", "medium", "high"], "thinkingDefault": "medium"}, {"id": "person-kimi-k3-1-pro-highspeed-261111", "name": "Kimi K3.1 Pro 高速", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"], "thinkingDefault": "high"}, {"id": "person-kimi-k3-1-pro-261111", "name": "Kimi K3.1 Pro", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"], "thinkingDefault": "high"}, {"id": "person-qwen4-max", "name": "Qwen 4 Max", "thinkingLevels": ["low", "high", "xhigh"], "thinkingDefault": "high"}, {"id": "person-glm-5-4", "name": "GLM 5.4", "thinkingLevels": ["low", "high", "max"], "thinkingDefault": "high"}, {"id": "person-deepseek-v4-pro-ga-260813", "name": "DeepSeek V4 Pro", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"], "thinkingDefault": "high"}, {"id": "person-kimi-k3-261111", "name": "Kimi K3", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"], "thinkingDefault": "high"}, {"id": "person-glm-5-3-261111", "name": "GLM 5.3", "thinkingLevels": ["low", "high", "max"], "thinkingDefault": "high"}, {"id": "person-glm-5-3-flash-261111", "name": "GLM 5.3 Flash", "thinkingLevels": ["low", "high", "max"], "thinkingDefault": "high"}]}] as const;

export const DOUBAO_MODELS = [{"id": "9", "name": "Auto", "thinkingLevels": ["low", "medium", "high"], "thinkingDefault": "medium"}, {"id": "seed-2-2-preview", "name": "豆包 2.2 Turbo", "thinkingLevels": ["low", "medium", "high"], "thinkingDefault": "high"}, {"id": "person-deepseek-v4-1-flash-261017", "name": "DeepSeek V4.1 Flash", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"], "thinkingDefault": "high"}, {"id": "seed-lite-7b", "name": "豆包 2.1 Lite", "thinkingLevels": ["low", "medium", "high"], "thinkingDefault": "medium"}, {"id": "person-kimi-k3-1-pro-highspeed-261111", "name": "Kimi K3.1 Pro 高速", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"], "thinkingDefault": "high"}, {"id": "person-kimi-k3-1-pro-261111", "name": "Kimi K3.1 Pro", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"], "thinkingDefault": "high"}, {"id": "person-qwen4-max", "name": "Qwen 4 Max", "thinkingLevels": ["low", "high", "xhigh"], "thinkingDefault": "high"}, {"id": "person-glm-5-4", "name": "GLM 5.4", "thinkingLevels": ["low", "high", "max"], "thinkingDefault": "high"}, {"id": "person-deepseek-v4-pro-ga-260813", "name": "DeepSeek V4 Pro", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"], "thinkingDefault": "high"}, {"id": "person-kimi-k3-261111", "name": "Kimi K3", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"], "thinkingDefault": "high"}, {"id": "person-glm-5-3-261111", "name": "GLM 5.3", "thinkingLevels": ["low", "high", "max"], "thinkingDefault": "high"}, {"id": "person-glm-5-3-flash-261111", "name": "GLM 5.3 Flash", "thinkingLevels": ["low", "high", "max"], "thinkingDefault": "high"}, {"id": "person-qwen3-8-max", "name": "Qwen 3.8 Max", "thinkingLevels": ["low", "high", "xhigh"], "thinkingDefault": "high"}, {"id": "person-qwen3-8-flash", "name": "Qwen 3.8 Flash", "thinkingLevels": ["low", "high", "xhigh"], "thinkingDefault": "high"}, {"id": "person-minimax-m4", "name": "MiniMax M4", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"], "thinkingDefault": "high"}, {"id": "person-minimax-m4-highspeed", "name": "MiniMax M4 高速", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"], "thinkingDefault": "high"}, {"id": "person-mimo-v2-6-pro", "name": "MiMo V2.6 Pro", "thinkingLevels": ["low", "medium", "high"], "thinkingDefault": "high"}, {"id": "person-mimo-v2-6-flash", "name": "MiMo V2.6 Flash", "thinkingLevels": ["low", "medium", "high"], "thinkingDefault": "high"}, {"id": "person-step-5", "name": "Step 5", "thinkingLevels": ["low", "medium", "high", "xhigh", "max"], "thinkingDefault": "high"}, {"id": "4", "name": "Doubao 2.1 Turbo", "thinkingLevels": ["low", "medium", "high"], "thinkingDefault": "high"}];

const machine = (id: string, name: string, os: string, accounts: Partial<Record<string, Slot>>, extra = {}) =>
  ({
    id,
    name,
    displayName: name,
    hostname: name,
    kind: 'remote',
    online: true,
    lastSeenAt: NOW,
    capabilities: { osPlatform: os, accounts, ...extra },
  }) as AccountsServer['machines'][number];

export type DoubaoOnMacbook = 'none' | 'signed-in';

export function prodAccountsServer(doubao: DoubaoOnMacbook = 'none'): AccountsServer {
  return accountsServer({
    serverAccounts: { codex: empty(), xai: empty(), copilot: empty() },
    machines: [
      machine('m-mini', 'mac-mini.local', 'darwin', {
        claude: empty(),
        codex: empty(),
        devin: slot(acct({ id: 'static-devin', label: 'Devin 订阅', state: 'signed-out' })),
        opencode: empty(),
        antigravity: slot(antigravity('ag-mini', 'owner.mini@gmail.com', 61)),
        codebuddy: empty(),
      }),
      machine('m-tw-dev', 'tw-dev', 'linux', {
        claude: slot(
          acct({
            id: 'cc-tw',
            label: 'owner@outlook.com',
            identity: 'owner@outlook.com',
            plan: 'Ultra',
            state: 'signed-in',
            usage: {
              updatedAt: NOW - 60_000,
              windows: [win('seven_day', 61, 3 * DAY, 7 * DAY)],
            },
          }),
        ),
        codex: slot(codex('cx-tw')),
        devin: empty(),
        opencode: slot(opencode('oc-tw', 'signed-in')),
        antigravity: slot(antigravity('ag-tw', 'owner.tw@gmail.com', 100, 'limited')),
        codebuddy: slot(codebuddy('cb-tw')),
      }),
      machine(
        'm-macbook',
        'macbook.local',
        'darwin',
        {
          claude: empty(),
          codex: slot(codex('cx-mba')),
          devin: empty(),
          opencode: slot(opencode('oc-mba', 'signed-out')),
          antigravity: slot(antigravity('ag-mba', 'owner.mba@gmail.com', 84)),
          codebuddy: slot(codebuddy('cb-mba')),
          doubao:
            doubao === 'none' ? empty() : slot(acct({ id: 'db-mba', label: '豆包', state: 'signed-in' })),
        },
        {
          acp: {
            agents: [
              { id: 'doubao', name: '豆包 (Doubao)', status: 'available', source: 'auto', version: '2.41.1', models: DOUBAO_MODELS },
            ],
          },
        },
      ),
    ],
  });
}

export const OPENCODE_GO = {
  kind: 'custom',
  id: 'p-opencode-go',
  providerId: 'opencode-go',
  label: 'OpenCode Go',
  accountName: null,
  baseUrl: 'https://opencode.ai/inference/go/openai/v1',
  api: 'openai-completions',
  authHeader: false,
  compat: { supportsDeveloperRole: false },
  configurationFingerprint: '0'.repeat(32),
  models: [
    { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5' },
    { id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash' },
    { id: 'iceman-contributor-free', name: 'Iceman Contributor Free' },
  ],
  createdBy: 'u1',
  createdAt: NOW - 20 * DAY,
  updatedAt: NOW - 18 * DAY,
};

const OPENCODE_GO_QUOTA = {
  windows: [
    { name: 'five_hour', utilization: 0.12, observedAt: NOW - 60_000, resetsAt: NOW + 3 * HOUR },
    { name: 'seven_day', utilization: 0.41, observedAt: NOW - 60_000, resetsAt: NOW + 4 * DAY },
    { name: 'billing_period', utilization: 0.27, observedAt: NOW - 60_000, resetsAt: NOW + 12 * DAY },
  ],
  activity: { fiveHour: { runs: 3, limited: 0 }, sevenDay: { runs: 19, limited: 0 }, resetsAt: null },
};

function discoveredModels(sources: readonly { runtime: string; provider?: string; hostname: string; models: readonly { id: string; name: string }[] }[], vendor: string) {
  const catalog = new Map<string, { id: string; name: string }>();
  const hosts = new Set<string>();
  for (const source of sources) {
    if (modelSourceVendor(source) !== vendor) continue;
    for (const { id, name } of source.models) if (!catalog.has(id)) catalog.set(id, { id, name });
    if (source.models.length > 0) hosts.add(source.hostname);
  }
  return { catalog, hosts: [...hosts] };
}

async function subscriptionModels(
  chosen: Map<string, { models: string[]; updatedAt: number }>,
  sources: Parameters<typeof discoveredModels>[0],
  route: Route,
  json: (body: unknown, status?: number) => Promise<void>,
  [, vendor = '', tail]: RegExpExecArray,
) {
  const { catalog, hosts } = discoveredModels(sources, vendor);
  if (tail === '/upstream') return json({ status: 'ok', models: [...catalog.values()] });
  if (tail === '/test')
    return json({ status: 'ok', reason: null, failure: null, httpStatus: null, detail: null, latencyMs: 1800 });
  if (route.request().method() === 'PUT') {
    const { models } = route.request().postDataJSON() as { models: string[] };
    chosen.set(vendor, { models, updatedAt: Date.now() });
  }
  const stored = chosen.get(vendor);
  const ids = stored?.models ?? [...catalog.keys()];
  return json({
    vendor,
    models: ids.map((id) => catalog.get(id) ?? { id, name: id }),
    chosen: stored !== undefined,
    missing: ids.filter((id) => !catalog.has(id)),
    hosts,
    testable: true,
    updatedAt: stored?.updatedAt ?? 0,
  });
}

export async function mountProdProviders(page: Page, doubao: DoubaoOnMacbook = 'none') {
  const server = prodAccountsServer(doubao);
  const chosen = new Map<string, { models: string[]; updatedAt: number }>();
  const sources = PROD_SOURCES.map((source) =>
    source.provider === 'acp:doubao' ? { ...source, models: DOUBAO_MODELS } : source,
  );
  await mockLive(page, { threads: [THREAD], messages: [], machines: server.machines }, (path, route, json) => {
    if (path === '/api/teams/t1/providers')
      return json({ presets: [], providers: [OPENCODE_GO], order: PROD_ORDER, canTestConnection: true });
    if (path === '/api/teams/t1/model-sources') return json({ sources });
    const offered = /^\/api\/teams\/t1\/subscription-models\/([a-z]+)(\/upstream|\/test)?$/.exec(path);
    if (offered !== null) return subscriptionModels(chosen, sources, route, json, offered);
    if (path.includes('/subscription-quota/')) return json(OPENCODE_GO_QUOTA);
    if (path === '/api/teams/t1/chief')
      return json({
        chief: { id: 'chief-u1-t1', userId: 'u1', teamId: 't1', agent: { agentId: 'agent-1' }, lastTurnAt: null, createdAt: 0, tz: null },
        agentActor: { ...AGENT, modelId: 'claude-sonnet-5-5' },
        context: null,
        watches: [],
        wakes: [],
        conversationModel: {
          choice: null,
          next: { provider: 'claude', modelId: 'claude-sonnet-5-5' },
          projectDefault: { provider: 'claude', modelId: 'claude-sonnet-5-5' },
          fromNextTurn: false,
          out: null,
        },
      });
    return accountsRoutes(server, path, route, json);
  });
  return Object.assign(server, { chosenModels: chosen });
}

const PROD_ORDER = [
  'account:antigravity',
  'account:claude',
  'account:codex',
  'account:devin',
  'account:opencode',
  'account:xai',
  'account:copilot',
  'account:codebuddy',
  'provider:p-opencode-go',
];
