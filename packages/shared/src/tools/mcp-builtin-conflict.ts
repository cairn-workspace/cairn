import { TOOL_NAMES } from '../protocol/tool-names.js';
export type BuiltinMcpConflictKind = 'desktop_cua' | 'managed_browser';

export type BrowserConnectorRole = 'managed_headless' | 'user_chrome';

export interface McpConflictCandidate {
  readonly slug?: string | null;
  readonly name?: string | null;
  readonly command?: string | null;
  readonly args?: readonly string[] | null;
}

export const BUILTIN_MANAGED_BROWSER_TOOL_NAMES: ReadonlySet<string> = new Set([
  TOOL_NAMES.browserNavigate,
  TOOL_NAMES.browserSnapshot,
  TOOL_NAMES.browserAct,
]);

const CUA_SLUGS = new Set(['cua-driver', 'cua_driver']);
const PLAYWRIGHT_PACKAGES = new Set([
  '@playwright/mcp',
  'playwright-mcp',
  '@executeautomation/playwright-mcp-server',
]);
const BROWSERMCP_PACKAGES = new Set(['@browsermcp/mcp', 'browsermcp']);

function commandBasename(command: string | null | undefined): string {
  if (typeof command !== 'string') return '';
  const trimmed = command.trim();
  if (trimmed === '') return '';
  const leaf = trimmed.split(/[\\/]/).at(-1) ?? trimmed;
  return leaf.toLowerCase().replace(/\.(exe|cmd|bat)$/, '');
}

function normalizedLabel(value: string | null | undefined): string {
  if (typeof value !== 'string') return '';
  return value.trim().toLowerCase();
}

function stripPackageVersion(token: string): string {
  const lower = token.trim().toLowerCase();
  if (lower.startsWith('@')) {
    const slash = lower.indexOf('/');
    if (slash === -1) return lower;
    const at = lower.indexOf('@', slash + 1);
    return at === -1 ? lower : lower.slice(0, at);
  }
  const at = lower.indexOf('@');
  return at === -1 ? lower : lower.slice(0, at);
}

function argTokens(args: readonly string[] | null | undefined): string[] {
  if (!Array.isArray(args)) return [];
  return args.flatMap((arg) => (typeof arg === 'string' ? arg.split(/\s+/).filter(Boolean) : []));
}

function isCuaDriverCandidate(candidate: McpConflictCandidate): boolean {
  if (commandBasename(candidate.command) === 'cua-driver') return true;
  if (CUA_SLUGS.has(normalizedLabel(candidate.slug))) return true;
  if (CUA_SLUGS.has(normalizedLabel(candidate.name))) return true;
  for (const token of argTokens(candidate.args)) {
    const base = commandBasename(token);
    if (base === 'cua-driver') return true;
    const pkg = stripPackageVersion(token);
    if (pkg === 'cua-driver' || pkg === '@cairn/cua-driver') return true;
  }
  return false;
}

function isPlaywrightCandidate(candidate: McpConflictCandidate): boolean {
  if (commandBasename(candidate.command) === 'playwright-mcp') return true;
  if (normalizedLabel(candidate.slug) === 'playwright') return true;
  if (normalizedLabel(candidate.name) === 'playwright') return true;
  for (const token of argTokens(candidate.args)) {
    const pkg = stripPackageVersion(token);
    if (PLAYWRIGHT_PACKAGES.has(pkg)) return true;
  }
  return false;
}

function isBrowserMcpCandidate(candidate: McpConflictCandidate): boolean {
  const slug = normalizedLabel(candidate.slug);
  const name = normalizedLabel(candidate.name);
  if (slug === 'browsermcp' || slug.startsWith('browsermcp-')) return true;
  if (name === 'browsermcp' || name.startsWith('browsermcp-')) return true;
  for (const token of argTokens(candidate.args)) {
    const pkg = stripPackageVersion(token);
    if (BROWSERMCP_PACKAGES.has(pkg)) return true;
  }
  return false;
}

export function builtinMcpConflictKind(
  candidate: McpConflictCandidate,
): BuiltinMcpConflictKind | null {
  if (isCuaDriverCandidate(candidate)) return 'desktop_cua';
  if (isPlaywrightCandidate(candidate)) return 'managed_browser';
  return null;
}

export function classifyBrowserConnectorRole(
  candidate: McpConflictCandidate,
): BrowserConnectorRole | null {
  if (isPlaywrightCandidate(candidate)) return 'managed_headless';
  if (isBrowserMcpCandidate(candidate)) return 'user_chrome';
  return null;
}
