import { chmodSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  ContextBreakdownCategory,
  ContextBreakdownItem,
  ContextBreakdownResponse,
  ContextCategoryKind,
  ContextTurnInjection,
  ContextTurnInjectionPart,
} from '@cairn/shared';
import { redactSecrets } from '@cairn/shared';
import { WAKE_ENDING_LEAD } from '../../prompts/coordinator-wakes.js';

export const MAX_CONTEXT_INJECTION_PREVIEW_CHARS = 1500;
export const MAX_CONTEXT_TURN_INJECTIONS = 12;

export interface McpToolDescriptor {
  readonly name: string;
  readonly description?: string | undefined;
  readonly inputSchema?: Readonly<Record<string, unknown>> | undefined;
  readonly alwaysLoad?: boolean | undefined;
}

export interface ContextInjectionLedger {
  sessionInjections: ContextBreakdownItem[];
  turnInjections: ContextTurnInjection[];
  mcpTools?: ContextBreakdownItem[];
  deferredMcpTools?: ContextBreakdownItem[];
  lastContextTokens: number | null;
  previousContextTokens: number | null;
  turnCounter: number;
}

export interface RawRuntimeContextBreakdown {
  readonly tokens: number;
  readonly contextWindow: number;
  readonly categories: ReadonlyArray<{
    readonly name: string;
    readonly tokens: number;
    readonly kind: ContextCategoryKind;
    readonly items?: ReadonlyArray<{ readonly name: string; readonly tokens: number }>;
  }>;
}

export interface ContextUsageSnapshot {
  readonly tokens: number;
  readonly contextWindow: number;
  readonly compactAt?: number | null | undefined;
}

const CJK_CHAR_RE = /[\u2e80-\u9fff\uf900-\ufaff\u3000-\u303f\uff00-\uffef]/g;

/**
 * Deterministic CJK-aware token estimate used only for Cairn-side injection
 * section previews and non-Claude fallback breakdowns.
 */
export function estimateTokens(text: string): number {
  const trimmed = text.trim();
  if (trimmed === '') return 0;
  const cjkMatches = trimmed.match(CJK_CHAR_RE);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const otherCount = Math.max(0, trimmed.length - cjkCount);
  return Math.max(1, Math.round(cjkCount / 1.5 + otherCount / 4));
}

function safePreview(text: string, maxChars = MAX_CONTEXT_INJECTION_PREVIEW_CHARS): string {
  const redacted = String(redactSecrets(text).value ?? '').trim();
  if (redacted.length <= maxChars) return redacted;
  return `${redacted.slice(0, maxChars)}\n…`;
}

function classifySystemSectionTag(title: string): string {
  const lower = title.toLowerCase();
  if (lower.includes('memory')) return 'memory';
  if (lower.includes('skill')) return 'skills';
  if (lower.includes('project instruction') || lower.includes('workspace project')) {
    return 'project';
  }
  if (lower.includes('global instruction')) return 'global';
  if (lower.includes('voice')) return 'voice';
  if (lower.includes('machine')) return 'routing';
  if (lower.includes('model')) return 'models';
  if (lower.includes('ship')) return 'ship';
  return 'system';
}

function inferLeadingSectionTitle(chunk: string): string {
  const heading = /^##\s+([^\n]+)/m.exec(chunk);
  if (heading?.[1]) return heading[1].trim();
  const firstLine = chunk.split(/\r?\n/, 1)[0]?.trim() ?? '';
  if (firstLine.startsWith('<') && firstLine.endsWith('>')) return firstLine.slice(1, -1);
  if (firstLine.length > 0 && firstLine.length <= 64) return firstLine;
  return 'Coordinator Protocol';
}

/**
 * Splits `appendSystemPrompt` into named, secret-redacted sections matching the
 * structure assembled by `defaultAppendSystemPromptLoader` (without touching `prompts.ts`).
 */
export function parseAppendSystemPromptSections(
  appendSystemPrompt: string | null | undefined,
): ContextBreakdownItem[] {
  if (!appendSystemPrompt || appendSystemPrompt.trim() === '') return [];
  const rawChunks = appendSystemPrompt
    .split(/\n{2,}(?=##\s+)/)
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

  const items: ContextBreakdownItem[] = [];
  for (const chunk of rawChunks) {
    const title = inferLeadingSectionTitle(chunk);
    const tag = classifySystemSectionTag(title);
    items.push({
      name: title,
      tokens: estimateTokens(chunk),
      tag,
      preview: safePreview(chunk),
    });
  }
  return items;
}

const KNOWN_TURN_PREFIX_PATTERNS: ReadonlyArray<{
  readonly kind: string;
  readonly label: string;
  readonly test: (block: string) => boolean;
}> = [
  {
    kind: 'handoff_state',
    label: 'Handoff State',
    test: (b) => b.startsWith('[Coordinator state at handoff]'),
  },
  {
    kind: 'handoff_summary',
    label: 'Earlier Summary',
    test: (b) => b.startsWith('[Summary of the earlier conversation]'),
  },
  {
    kind: 'handoff_turns',
    label: 'Handoff Turns',
    test: (b) => b.startsWith('[Conversation handoff summary'),
  },
  {
    kind: 'shadow_delta',
    label: 'Incremental Turns',
    test: (b) =>
      b.startsWith('[Recent turns during') ||
      b.startsWith('[Turns since') ||
      b.startsWith('[Shadow compaction'),
  },
  {
    kind: 'tools_changed',
    label: 'Tools Updated',
    test: (b) => b.startsWith('[Tools updated]'),
  },
  {
    kind: 'memory_tail',
    label: 'Memory Delta',
    test: (b) =>
      b.startsWith('[Memory updated') ||
      b.startsWith('## Memory update') ||
      b.startsWith('[Updated memory') ||
      b.startsWith('[New memory'),
  },
  {
    kind: 'subdir_agents',
    label: 'Subdir AGENTS.md',
    test: (b) => b.startsWith('[Directory instructions') || b.startsWith('[AGENTS.md'),
  },
  {
    kind: 'worker_decisions',
    label: 'Worker Decisions',
    test: (b) =>
      b.startsWith('[Settled worker') ||
      b.startsWith('[Owner answered') ||
      b.startsWith('[Worker decision'),
  },
  {
    kind: 'reanchor',
    label: 'Discipline Re-anchor',
    test: (b) =>
      b.startsWith('[Reminder') || b.startsWith('[Discipline') || b.startsWith('[Re-anchor'),
  },
];

function classifyWrapperTrigger(
  composedBody: string,
  fallbackTrigger: string,
): {
  kind: string;
  label: string;
  innerBody: string;
  wrapperText: string | null;
} | null {
  for (const tag of ['worker_completion', 'ask_user_followup', 'automation_wake']) {
    const prefix = `[${tag}]`;
    if (composedBody.startsWith(prefix)) {
      const rest = composedBody.slice(prefix.length).trim();
      const closeIdx = rest.lastIndexOf(WAKE_ENDING_LEAD);
      if (closeIdx !== -1) {
        return {
          kind: 'system_wrapper',
          label: `${tag} Wrapper`,
          innerBody: rest.slice(0, closeIdx).trim(),
          wrapperText: `${prefix}\n${rest.slice(closeIdx).trim()}`,
        };
      }
      return {
        kind: 'system_wrapper',
        label: `${tag} Wrapper`,
        innerBody: rest,
        wrapperText: prefix,
      };
    }
  }
  if (fallbackTrigger !== 'user') return null;
  return null;
}

function partFrom(kind: string, label: string, text: string): ContextTurnInjectionPart {
  return {
    kind,
    label,
    tokens: estimateTokens(text),
    chars: text.length,
    preview: safePreview(text),
  };
}

/**
 * Separates the actual user/wake prompt from every Cairn-injected prefix or
 * wrapper block produced by `composeTurnPrompt` and `formatTurnPrompt`.
 */
export function decomposeCoordinatorTurnPrompt(input: {
  readonly rawUserPrompt: string;
  readonly composedPrompt: string;
  readonly trigger: string;
  readonly turnId?: string | undefined;
  readonly at: number;
  readonly turnIndex: number;
}): ContextTurnInjection {
  const parts: ContextTurnInjectionPart[] = [];
  const rawTrimmed = input.rawUserPrompt.trim();
  const composed = input.composedPrompt.trim();

  // Locate `[Current message]` marker if a handoff wrapped the user turn.
  const currentMarker = '\n\n[Current message]\n';
  let prefixSection = '';
  let currentSection = composed;
  const markerIdx = composed.indexOf(currentMarker);
  if (markerIdx !== -1) {
    prefixSection = composed.slice(0, markerIdx).trim();
    currentSection = composed.slice(markerIdx + currentMarker.length).trim();
  } else {
    const wrapperTagIdx = ['[worker_completion]', '[ask_user_followup]', '[automation_wake]']
      .map((tag) => composed.indexOf(tag))
      .filter((idx) => idx >= 0)
      .sort((a, b) => a - b)[0];
    if (wrapperTagIdx !== undefined) {
      prefixSection = wrapperTagIdx > 0 ? composed.slice(0, wrapperTagIdx).trim() : '';
      currentSection = composed.slice(wrapperTagIdx).trim();
    } else if (
      rawTrimmed !== '' &&
      composed.endsWith(rawTrimmed) &&
      composed.length > rawTrimmed.length
    ) {
      prefixSection = composed.slice(0, composed.length - rawTrimmed.length).trim();
      currentSection = rawTrimmed;
    } else if (rawTrimmed !== '') {
      const rawIdx = composed.lastIndexOf(rawTrimmed);
      if (rawIdx > 0) {
        prefixSection = composed.slice(0, rawIdx).trim();
        currentSection = composed.slice(rawIdx).trim();
      }
    }
  }

  if (prefixSection !== '') {
    const blocks = prefixSection
      .split(/\n{2,}/)
      .map((b) => b.trim())
      .filter((b) => b.length > 0);
    for (const block of blocks) {
      const matched = KNOWN_TURN_PREFIX_PATTERNS.find((entry) => entry.test(block));
      if (matched) {
        parts.push(partFrom(matched.kind, matched.label, block));
      } else {
        parts.push(partFrom('injected_context', 'Injected Context', block));
      }
    }
  }

  const wrapped = classifyWrapperTrigger(currentSection, input.trigger);
  if (wrapped) {
    if (wrapped.wrapperText) {
      parts.push(partFrom(wrapped.kind, wrapped.label, wrapped.wrapperText));
    }
    if (wrapped.innerBody !== '') {
      parts.push(
        partFrom(
          'user_input',
          input.trigger === 'user' ? 'User Input' : 'Wake Payload',
          wrapped.innerBody,
        ),
      );
    }
  } else if (currentSection !== '') {
    parts.push(
      partFrom(
        'user_input',
        input.trigger === 'user' ? 'User Input' : 'Wake Payload',
        currentSection,
      ),
    );
  }

  const userTokens = parts
    .filter((p) => p.kind === 'user_input')
    .reduce((sum, p) => sum + p.tokens, 0);
  const injectedTokens = parts
    .filter((p) => p.kind !== 'user_input')
    .reduce((sum, p) => sum + p.tokens, 0);
  const totalTokens = userTokens + injectedTokens;

  return {
    turnIndex: input.turnIndex,
    ...(input.turnId ? { turnId: input.turnId } : {}),
    at: input.at,
    trigger: input.trigger,
    totalTokens,
    injectedTokens,
    userTokens,
    parts,
  };
}

export function contextInjectionLedgerPath(streamsDir: string, sessionId: string): string {
  return join(streamsDir, `${sessionId}.context-injections.json`);
}

function emptyLedger(): ContextInjectionLedger {
  return {
    sessionInjections: [],
    turnInjections: [],
    mcpTools: [],
    deferredMcpTools: [],
    lastContextTokens: null,
    previousContextTokens: null,
    turnCounter: 0,
  };
}

export function readContextInjectionLedger(filePath: string): ContextInjectionLedger {
  try {
    const parsed = JSON.parse(readFileSync(filePath, 'utf8')) as Partial<ContextInjectionLedger>;
    return {
      sessionInjections: Array.isArray(parsed.sessionInjections) ? parsed.sessionInjections : [],
      turnInjections: Array.isArray(parsed.turnInjections) ? parsed.turnInjections : [],
      mcpTools: Array.isArray(parsed.mcpTools) ? parsed.mcpTools : [],
      deferredMcpTools: Array.isArray(parsed.deferredMcpTools) ? parsed.deferredMcpTools : [],
      lastContextTokens:
        typeof parsed.lastContextTokens === 'number' && Number.isFinite(parsed.lastContextTokens)
          ? parsed.lastContextTokens
          : null,
      previousContextTokens:
        typeof parsed.previousContextTokens === 'number' &&
        Number.isFinite(parsed.previousContextTokens)
          ? parsed.previousContextTokens
          : null,
      turnCounter:
        typeof parsed.turnCounter === 'number' &&
        Number.isInteger(parsed.turnCounter) &&
        parsed.turnCounter >= 0
          ? parsed.turnCounter
          : 0,
    };
  } catch {
    return emptyLedger();
  }
}

export function writeContextInjectionLedger(
  filePath: string,
  ledger: ContextInjectionLedger,
): void {
  const tmpPath = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmpPath, `${JSON.stringify(ledger)}\n`, { mode: 0o600 });
  chmodSync(tmpPath, 0o600);
  renameSync(tmpPath, filePath);
}

export function estimateMcpToolTokens(tool: McpToolDescriptor): number {
  const payload = JSON.stringify({
    name: tool.name,
    description: tool.description ?? '',
    inputSchema: tool.inputSchema ?? {},
  });
  return Math.max(1, estimateTokens(payload));
}

export function summarizeMcpTools(tools: readonly McpToolDescriptor[]): {
  resident: ContextBreakdownItem[];
  deferred: ContextBreakdownItem[];
} {
  const resident: ContextBreakdownItem[] = [];
  const deferred: ContextBreakdownItem[] = [];
  for (const tool of tools) {
    const desc = typeof tool.description === 'string' ? tool.description.trim() : '';
    const item: ContextBreakdownItem = {
      name: tool.name,
      tokens: estimateMcpToolTokens(tool),
      ...(desc !== '' ? { preview: safePreview(desc) } : {}),
    };
    if (tool.alwaysLoad === false) deferred.push(item);
    else resident.push(item);
  }
  resident.sort((a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name));
  deferred.sort((a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name));
  return { resident, deferred };
}

export function recordSessionInjections(
  streamsDir: string,
  sessionId: string,
  appendSystemPrompt: string | null | undefined,
  mcpTools?: readonly McpToolDescriptor[],
): void {
  try {
    const filePath = contextInjectionLedgerPath(streamsDir, sessionId);
    const ledger = readContextInjectionLedger(filePath);
    ledger.sessionInjections = parseAppendSystemPromptSections(appendSystemPrompt);
    if (mcpTools !== undefined) {
      const summarized = summarizeMcpTools(mcpTools);
      ledger.mcpTools = summarized.resident;
      ledger.deferredMcpTools = summarized.deferred;
    }
    writeContextInjectionLedger(filePath, ledger);
  } catch {
    // Non-fatal inspection ledger write must never block session opening.
  }
}

export function recordTurnInjection(
  streamsDir: string,
  sessionId: string,
  input: {
    readonly rawUserPrompt: string;
    readonly composedPrompt: string;
    readonly trigger: string;
    readonly turnId?: string | undefined;
    readonly at?: number;
  },
): void {
  try {
    const filePath = contextInjectionLedgerPath(streamsDir, sessionId);
    const ledger = readContextInjectionLedger(filePath);
    const nextIndex = ledger.turnCounter + 1;
    const entry = decomposeCoordinatorTurnPrompt({
      rawUserPrompt: input.rawUserPrompt,
      composedPrompt: input.composedPrompt,
      trigger: input.trigger,
      turnId: input.turnId,
      at: input.at ?? Date.now(),
      turnIndex: nextIndex,
    });
    ledger.turnCounter = nextIndex;
    ledger.turnInjections = [entry, ...ledger.turnInjections].slice(0, MAX_CONTEXT_TURN_INJECTIONS);
    writeContextInjectionLedger(filePath, ledger);
  } catch {
    // Non-fatal inspection ledger write must never block turn execution.
  }
}

export function recordContextTokenSnapshot(
  streamsDir: string,
  sessionId: string,
  contextTokens: number,
): void {
  if (!Number.isFinite(contextTokens) || contextTokens < 0) return;
  try {
    const filePath = contextInjectionLedgerPath(streamsDir, sessionId);
    const ledger = readContextInjectionLedger(filePath);
    if (ledger.lastContextTokens === contextTokens) return;
    ledger.previousContextTokens = ledger.lastContextTokens;
    ledger.lastContextTokens = contextTokens;
    writeContextInjectionLedger(filePath, ledger);
  } catch {
    // Non-fatal inspection ledger write must never block usage recording.
  }
}

const RUNTIME_CATEGORY_KEYS: Readonly<Record<string, string>> = {
  messages: 'messages',
  'mcp tools': 'mcp_tools',
  'system tools': 'system_tools',
  'system prompt': 'system_prompt',
  skills: 'skills',
  'mcp server instructions': 'mcp_instructions',
  'custom agents': 'custom_agents',
  'memory files': 'memory_files',
  memory: 'memory_files',
  'autocompact buffer': 'autocompact_buffer',
  'auto-compact buffer': 'autocompact_buffer',
  'free space': 'free_space',
  'mcp tools (deferred)': 'mcp_tools_deferred',
  'system tools (deferred)': 'system_tools_deferred',
};

export function normalizeRuntimeCategoryKey(name: string, kind: ContextCategoryKind): string {
  const normalized = name.trim().toLowerCase();
  const mapped = RUNTIME_CATEGORY_KEYS[normalized];
  if (mapped) return mapped;
  const slug = normalized
    .replace(/[^\p{L}\p{N}]+/gu, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
  if (slug !== '') return slug;
  return kind;
}

function deltaSinceLastUpdate(
  ledger: ContextInjectionLedger,
  currentTokens: number,
): number | null {
  if (ledger.previousContextTokens !== null && currentTokens > ledger.previousContextTokens) {
    return currentTokens - ledger.previousContextTokens;
  }
  const latestTurn = ledger.turnInjections[0];
  if (latestTurn && latestTurn.totalTokens > 0) return latestTurn.totalTokens;
  return null;
}

function buildEstimatedCategories(args: {
  readonly tokens: number;
  readonly contextWindow: number;
  readonly compactAt: number | null;
  readonly deltaTokens: number | null;
  readonly ledger: ContextInjectionLedger;
  readonly mcpToolNames?: readonly string[];
}): ContextBreakdownCategory[] {
  const { tokens, contextWindow, compactAt, deltaTokens, ledger, mcpToolNames } = args;
  const memoryItems = ledger.sessionInjections.filter((s) => s.tag === 'memory');
  const skillItems = ledger.sessionInjections.filter((s) => s.tag === 'skills');
  const systemItems = ledger.sessionInjections.filter(
    (s) => s.tag !== 'memory' && s.tag !== 'skills',
  );

  const memoryTokens = memoryItems.reduce((s, i) => s + i.tokens, 0);
  const skillTokens = skillItems.reduce((s, i) => s + i.tokens, 0);
  const systemTokens = systemItems.reduce((s, i) => s + i.tokens, 0);
  const ledgerMcp = ledger.mcpTools ?? [];
  const mcpItems: ContextBreakdownItem[] =
    ledgerMcp.length > 0
      ? ledgerMcp
      : (mcpToolNames ?? []).map((name) => ({
          name,
          tokens: 0,
        }));
  const mcpTokens = mcpItems.reduce((s, i) => s + i.tokens, 0);
  const deferredMcpItems = ledger.deferredMcpTools ?? [];
  const deferredMcpTokens = deferredMcpItems.reduce((s, i) => s + i.tokens, 0);

  const overhead = memoryTokens + skillTokens + systemTokens + mcpTokens;
  const usedDelta =
    deltaTokens !== null && deltaTokens > 0
      ? Math.min(deltaTokens, Math.max(0, tokens - overhead))
      : 0;
  const messageTokens = Math.max(0, tokens - overhead - usedDelta);
  const reservedTokens =
    compactAt !== null && contextWindow > compactAt ? Math.max(0, contextWindow - compactAt) : 0;
  const freeTokens = contextWindow > 0 ? Math.max(0, contextWindow - tokens - reservedTokens) : 0;

  const categories: ContextBreakdownCategory[] = [];
  if (messageTokens > 0 || tokens === 0) {
    categories.push({ key: 'messages', name: 'Messages', tokens: messageTokens, kind: 'used' });
  }
  if (mcpItems.length > 0) {
    categories.push({
      key: 'mcp_tools',
      name: 'MCP tools',
      tokens: mcpTokens,
      kind: 'used',
      items: mcpItems,
    });
  }
  if (systemTokens > 0) {
    categories.push({
      key: 'system_prompt',
      name: 'System prompt',
      tokens: systemTokens,
      kind: 'used',
      items: systemItems,
    });
  }
  if (skillTokens > 0) {
    categories.push({
      key: 'skills',
      name: 'Skills',
      tokens: skillTokens,
      kind: 'used',
      items: skillItems,
    });
  }
  if (memoryTokens > 0) {
    categories.push({
      key: 'memory_files',
      name: 'Memory files',
      tokens: memoryTokens,
      kind: 'used',
      items: memoryItems,
    });
  }
  if (usedDelta > 0) {
    categories.push({
      key: 'delta_since_update',
      name: 'New since last update',
      tokens: usedDelta,
      kind: 'used',
    });
  }
  if (reservedTokens > 0) {
    categories.push({
      key: 'autocompact_buffer',
      name: 'Autocompact buffer',
      tokens: reservedTokens,
      kind: 'reserved',
    });
  }
  if (contextWindow > 0) {
    categories.push({
      key: 'free_space',
      name: 'Free space',
      tokens: freeTokens,
      kind: 'free',
    });
  }
  if (deferredMcpItems.length > 0) {
    categories.push({
      key: 'mcp_tools_deferred',
      name: 'MCP tools (deferred)',
      tokens: deferredMcpTokens,
      kind: 'deferred',
      items: deferredMcpItems,
    });
  }
  return categories;
}

export function buildContextBreakdownResponse(args: {
  readonly runtimeBreakdown: RawRuntimeContextBreakdown | null;
  readonly usage: ContextUsageSnapshot | null;
  readonly compactAt?: number | null | undefined;
  readonly runtime?: string | null | undefined;
  readonly model?: string | null | undefined;
  readonly ledger: ContextInjectionLedger;
  readonly mcpToolNames?: readonly string[];
}): ContextBreakdownResponse {
  const tokens = args.runtimeBreakdown?.tokens ?? args.usage?.tokens ?? 0;
  const contextWindow = args.runtimeBreakdown?.contextWindow ?? args.usage?.contextWindow ?? 0;
  const compactAt = args.compactAt ?? args.usage?.compactAt ?? null;
  const deltaTokens = deltaSinceLastUpdate(args.ledger, tokens);

  if (args.runtimeBreakdown !== null) {
    const categories: ContextBreakdownCategory[] = args.runtimeBreakdown.categories.map((cat) => ({
      key: normalizeRuntimeCategoryKey(cat.name, cat.kind),
      name: cat.name,
      tokens: cat.tokens,
      kind: cat.kind,
      ...(cat.items && cat.items.length > 0 ? { items: [...cat.items] } : {}),
    }));
    const hasDelta = categories.some((c) => c.key === 'delta_since_update');
    if (!hasDelta && deltaTokens !== null && deltaTokens > 0) {
      const insertAt = categories.findIndex(
        (c) => c.kind === 'reserved' || c.kind === 'free' || c.kind === 'deferred',
      );
      const deltaCat: ContextBreakdownCategory = {
        key: 'delta_since_update',
        name: 'New since last update',
        tokens: deltaTokens,
        kind: 'used',
      };
      if (insertAt === -1) categories.push(deltaCat);
      else categories.splice(insertAt, 0, deltaCat);
    }
    return {
      source: 'runtime',
      runtime: args.runtime ?? null,
      model: args.model ?? null,
      tokens,
      contextWindow,
      compactAt,
      deltaTokens,
      categories,
      sessionInjections: args.ledger.sessionInjections,
      turnInjections: args.ledger.turnInjections,
    };
  }

  return {
    source: 'estimated',
    runtime: args.runtime ?? null,
    model: args.model ?? null,
    tokens,
    contextWindow,
    compactAt,
    deltaTokens,
    categories: buildEstimatedCategories({
      tokens,
      contextWindow,
      compactAt,
      deltaTokens,
      ledger: args.ledger,
      mcpToolNames: args.mcpToolNames,
    }),
    sessionInjections: args.ledger.sessionInjections,
    turnInjections: args.ledger.turnInjections,
  };
}

/**
 * Extracts worker `turnInjections` directly from persisted OAR stream `user`
 * records (newest first, secret-redacted) without touching the worker prompt path.
 */
export function extractWorkerTurnInjections(
  records: ReadonlyArray<{
    readonly kind: string;
    readonly at: number;
    readonly payload: unknown;
  }>,
): ContextTurnInjection[] {
  const userRecords: Array<{ at: number; text: string; trigger: string }> = [];
  for (const record of records) {
    if (record.kind !== 'user') continue;
    let text = '';
    if (typeof record.payload === 'string') {
      text = record.payload;
    } else if (record.payload !== null && typeof record.payload === 'object') {
      const obj = record.payload as Record<string, unknown>;
      const raw = obj.text ?? obj.content ?? obj.message;
      if (typeof raw === 'string') text = raw;
      else if (Array.isArray(raw)) {
        text = raw
          .map((item) =>
            item !== null &&
            typeof item === 'object' &&
            typeof (item as { text?: unknown }).text === 'string'
              ? (item as { text: string }).text
              : '',
          )
          .join('\n');
      }
    }
    const trimmed = text.trim();
    if (trimmed === '') continue;
    const isHandoff = trimmed.startsWith('[') && trimmed.toLowerCase().includes('handoff');
    userRecords.push({
      at: record.at,
      text: trimmed,
      trigger: isHandoff ? 'handoff' : 'user',
    });
  }

  return userRecords
    .map((entry, idx) =>
      decomposeCoordinatorTurnPrompt({
        rawUserPrompt: entry.text,
        composedPrompt: entry.text,
        trigger: entry.trigger,
        at: entry.at,
        turnIndex: idx + 1,
      }),
    )
    .reverse()
    .slice(0, MAX_CONTEXT_TURN_INJECTIONS);
}
