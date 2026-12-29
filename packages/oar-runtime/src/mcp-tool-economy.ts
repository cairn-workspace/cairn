import { type HarnessMcpLoadingTier, TOOL_NAMES } from '@cairn/shared';
export interface McpToolAnnotations {
  readonly title?: string;
  readonly readOnlyHint?: boolean;
  readonly destructiveHint?: boolean;
  readonly idempotentHint?: boolean;
  readonly openWorldHint?: boolean;
  readonly [key: string]: unknown;
}

export const DEFAULT_MAX_DIRECT_TOOLS = 20;
export const DEFAULT_MAX_DIRECT_SCHEMA_BYTES = 30 * 1024;
export const DEFAULT_LAZY_LIST_SAFETY_CEILING = 200;
export const MCP_SEARCH_TOOLS_NAME = TOOL_NAMES.mcpSearchTools;
export const MCP_CALL_TOOL_NAME = TOOL_NAMES.mcpCallTool;

export interface ToolEconomyOptions {
  /** Enable dual-path on-demand MCP tool loading (default true). */
  readonly enabled?: boolean;
  /** Maximum direct tools before non-Claude clients switch to search/call meta-tools (default 20). */
  readonly maxDirectTools?: number;
  /** Maximum serialized `tools/list` schema bytes before non-Claude clients switch to meta-tools (default 30KB). */
  readonly maxDirectSchemaBytes?: number;
  readonly maxLazyListTools?: number;
}

export interface ToolEconomyCandidate {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly annotations?: McpToolAnnotations;
  readonly alwaysLoad?: boolean;
}

export interface McpToolDescriptor {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: { type: 'object'; [key: string]: unknown };
  readonly annotations?: McpToolAnnotations;
  readonly _meta?: Record<string, unknown>;
}

export interface ToolSearchMatch {
  readonly name: string;
  readonly description?: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  readonly score: number;
}

/** initialize clientInfo.name sent by Claude Code (measured on claude 2.1.345). */
export const CLAUDE_CODE_CLIENT_NAME = 'claude-code';
export const ANTIGRAVITY_CLIENT_NAME = 'antigravity-client';

export function isClaudeCodeClient(clientName: string | undefined): boolean {
  return clientName === CLAUDE_CODE_CLIENT_NAME;
}

const CAMEL_CASE_BOUNDARY_RE = /([\p{Ll}\p{Nd}])(\p{Lu})/gu;
const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const TOKEN_SEGMENT_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+|\p{Extended_Pictographic}|(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])[\p{L}\p{N}])+/gu;

export function tokenizeText(text: string): string[] {
  if (text === '') return [];
  const normalized = text.normalize('NFKC').replace(CAMEL_CASE_BOUNDARY_RE, '$1 $2').toLowerCase();
  const tokens: string[] = [];
  for (const match of normalized.matchAll(TOKEN_SEGMENT_RE)) {
    const segment = match[0];
    if (CJK_CHAR_RE.test(segment)) {
      const chars = Array.from(segment);
      if (chars.length === 1) {
        const only = chars[0];
        if (only !== undefined) tokens.push(only);
      } else {
        for (let i = 0; i < chars.length - 1; i += 1) {
          tokens.push(`${chars[i]}${chars[i + 1]}`);
        }
      }
      continue;
    }
    tokens.push(segment);
  }
  return tokens;
}

function schemaPropertyKeys(inputSchema: Readonly<Record<string, unknown>>): string[] {
  const props = inputSchema.properties;
  if (typeof props !== 'object' || props === null || Array.isArray(props)) return [];
  return Object.keys(props);
}

function termFrequencies(tokens: readonly string[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const token of tokens) {
    counts.set(token, (counts.get(token) ?? 0) + 1);
  }
  return counts;
}

interface IndexedTool {
  readonly tool: ToolEconomyCandidate;
  readonly nameTokens: readonly string[];
  readonly descTokens: readonly string[];
  readonly propTokens: readonly string[];
  readonly nameTf: ReadonlyMap<string, number>;
  readonly descTf: ReadonlyMap<string, number>;
  readonly propTf: ReadonlyMap<string, number>;
}

const BM25F_K1 = 1.2;
const BM25F_B = 0.75;
const FIELD_WEIGHT_NAME = 3.0;
const FIELD_WEIGHT_PROPS = 2.0;
const FIELD_WEIGHT_DESC = 1.5;

/**
 * Scores permitted tools against `query` using exact-match boosts plus BM25F
 * across tool `name`, `description`, and `inputSchema.properties` keys.
 */
export function searchToolsBm25f(
  tools: readonly ToolEconomyCandidate[],
  query: string,
  limit = 8,
): ToolSearchMatch[] {
  const normalizedQuery = query.trim().normalize('NFKC').toLowerCase();
  const queryTokens = Array.from(new Set(tokenizeText(query)));
  if (normalizedQuery === '' || queryTokens.length === 0 || tools.length === 0) {
    return [];
  }

  const indexed: IndexedTool[] = tools.map((tool) => {
    const nameTokens = tokenizeText(tool.name);
    const descTokens = tokenizeText(tool.description ?? '');
    const propTokens = schemaPropertyKeys(tool.inputSchema).flatMap(tokenizeText);
    return {
      tool,
      nameTokens,
      descTokens,
      propTokens,
      nameTf: termFrequencies(nameTokens),
      descTf: termFrequencies(descTokens),
      propTf: termFrequencies(propTokens),
    };
  });

  const n = indexed.length;
  const avgNameLen = Math.max(
    1,
    indexed.reduce((sum, item) => sum + item.nameTokens.length, 0) / n,
  );
  const avgDescLen = Math.max(
    1,
    indexed.reduce((sum, item) => sum + item.descTokens.length, 0) / n,
  );
  const avgPropLen = Math.max(
    1,
    indexed.reduce((sum, item) => sum + item.propTokens.length, 0) / n,
  );

  const docFreq = new Map<string, number>();
  for (const term of queryTokens) {
    let df = 0;
    for (const item of indexed) {
      if (item.nameTf.has(term) || item.descTf.has(term) || item.propTf.has(term)) {
        df += 1;
      }
    }
    docFreq.set(term, df);
  }

  const matches: ToolSearchMatch[] = [];
  for (const item of indexed) {
    let score = 0;
    const lowerName = item.tool.name.toLowerCase();
    if (lowerName === normalizedQuery) {
      score += 100;
    } else if (lowerName.includes(normalizedQuery)) {
      score += 10;
    }

    const nameNorm = 1 - BM25F_B + BM25F_B * (item.nameTokens.length / avgNameLen);
    const descNorm = 1 - BM25F_B + BM25F_B * (item.descTokens.length / avgDescLen);
    const propNorm = 1 - BM25F_B + BM25F_B * (item.propTokens.length / avgPropLen);

    for (const term of queryTokens) {
      const tfName = (item.nameTf.get(term) ?? 0) / nameNorm;
      const tfDesc = (item.descTf.get(term) ?? 0) / descNorm;
      const tfProp = (item.propTf.get(term) ?? 0) / propNorm;
      const weightedTf =
        FIELD_WEIGHT_NAME * tfName + FIELD_WEIGHT_DESC * tfDesc + FIELD_WEIGHT_PROPS * tfProp;
      if (weightedTf <= 0) continue;

      const df = docFreq.get(term) ?? 0;
      const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
      score += idf * ((weightedTf * (BM25F_K1 + 1)) / (weightedTf + BM25F_K1));
    }

    if (score > 0) {
      matches.push({
        name: item.tool.name,
        ...(item.tool.description !== undefined ? { description: item.tool.description } : {}),
        inputSchema: item.tool.inputSchema,
        score: Number(score.toFixed(4)),
      });
    }
  }

  const clampedLimit = Math.min(20, Math.max(1, Math.floor(limit)));
  matches.sort((a, b) => b.score - a.score || a.name.localeCompare(b.name));
  return matches.slice(0, clampedLimit);
}

const CONNECTOR_PREFIX_RE = /^(connector_[a-z0-9_-]+)__/i;

export function summarizeDeferredToolNamespaces(
  deferredTools: readonly ToolEconomyCandidate[],
): string {
  const connectorCounts = new Map<string, number>();
  let machineCount = 0;
  const standalone: string[] = [];
  for (const tool of deferredTools) {
    const match = CONNECTOR_PREFIX_RE.exec(tool.name);
    if (match?.[1] !== undefined) {
      const prefix = match[1].toLowerCase();
      connectorCounts.set(prefix, (connectorCounts.get(prefix) ?? 0) + 1);
      continue;
    }
    if (tool.name.startsWith('machine_')) {
      machineCount += 1;
      continue;
    }
    standalone.push(tool.name);
  }
  const parts: string[] = [];
  for (const [prefix, count] of [...connectorCounts.entries()].sort((a, b) =>
    a[0].localeCompare(b[0]),
  )) {
    parts.push(`${prefix}__* (${count})`);
  }
  if (machineCount > 0) parts.push(`machine_* (${machineCount})`);
  const sortedStandalone = standalone.sort((a, b) => a.localeCompare(b));
  parts.push(...sortedStandalone);
  return parts.join(', ');
}

export function buildSearchToolsDescriptor(
  deferredTools: readonly ToolEconomyCandidate[],
): McpToolDescriptor {
  if (deferredTools.length === 0) return MCP_SEARCH_TOOLS_DESCRIPTOR;
  const summary = summarizeDeferredToolNamespaces(deferredTools);
  return {
    ...MCP_SEARCH_TOOLS_DESCRIPTOR,
    description: `Search additional on-demand MCP tools (${deferredTools.length} available: ${summary}) by keyword before invoking via mcp_call_tool. Prefer checking here when a request matches one of these tool groups.`,
  };
}

export const MCP_SEARCH_TOOLS_DESCRIPTOR: McpToolDescriptor = {
  name: MCP_SEARCH_TOOLS_NAME,
  description:
    'Search available MCP tools by name, description, or parameter names to discover schemas before calling mcp_call_tool.',
  inputSchema: {
    type: 'object',
    properties: {
      query: {
        type: 'string',
        description: 'Search query (tool name, keywords, or argument names).',
      },
      limit: {
        type: 'number',
        description: 'Maximum number of matching tools to return (default 8, max 20).',
      },
    },
    required: ['query'],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true },
};

export const MCP_CALL_TOOL_DESCRIPTOR: McpToolDescriptor = {
  name: MCP_CALL_TOOL_NAME,
  description:
    'Invoke a permitted MCP tool discovered via mcp_search_tools by exact name and arguments object.',
  inputSchema: {
    type: 'object',
    properties: {
      name: {
        type: 'string',
        description: 'Exact name of the tool to invoke.',
      },
      arguments: {
        type: 'object',
        description: 'Arguments object matching the target tool inputSchema.',
      },
    },
    required: ['name'],
    additionalProperties: false,
  },
};

function formatToolDescriptor(
  tool: ToolEconomyCandidate,
  withAnthropicAlwaysLoad: boolean,
): McpToolDescriptor {
  return {
    name: tool.name,
    ...(tool.description !== undefined ? { description: tool.description } : {}),
    inputSchema: tool.inputSchema as { type: 'object'; [key: string]: unknown },
    ...(tool.annotations !== undefined ? { annotations: tool.annotations } : {}),
    ...(withAnthropicAlwaysLoad && tool.alwaysLoad === true
      ? { _meta: { 'anthropic/alwaysLoad': true } }
      : {}),
  };
}

export interface BuildToolsListInput {
  readonly permittedTools: readonly ToolEconomyCandidate[];
  readonly clientName: string | undefined;
  readonly mcpLoadingTier?: HarnessMcpLoadingTier;
  readonly economy: ToolEconomyOptions | undefined;
  readonly queryResultTool: ToolEconomyCandidate;
  readonly hasStoredResults: boolean;
  readonly codeModeTool?: ToolEconomyCandidate;
}

/**
 * Computes the `tools/list` response for the active MCP client:
 * - Claude Code (clientInfo.name `claude-code`): returns all permitted tools, tagging `alwaysLoad` tools with `_meta['anthropic/alwaysLoad']`.
 * - Non-Claude CLI over threshold (`count > maxDirectTools` or `schemaBytes >= maxDirectSchemaBytes`):
 *   returns only `alwaysLoad` tools + `mcp_search_tools` + `mcp_call_tool` + optional `mcp_execute_js` + `query_result`.
 * - Otherwise: returns all permitted tools directly plus optional `mcp_execute_js` and `query_result`.
 * `query_result` is always listed from session start; `mcp_execute_js` is listed whenever provided and `permittedTools.length > 0`.
 */
export function buildEconomyToolsList(input: BuildToolsListInput): McpToolDescriptor[] {
  const enabled = input.economy?.enabled !== false;
  const maxDirectTools = input.economy?.maxDirectTools ?? DEFAULT_MAX_DIRECT_TOOLS;
  const maxDirectSchemaBytes =
    input.economy?.maxDirectSchemaBytes ?? DEFAULT_MAX_DIRECT_SCHEMA_BYTES;
  const maxLazyListTools = input.economy?.maxLazyListTools ?? DEFAULT_LAZY_LIST_SAFETY_CEILING;

  const directTools = input.permittedTools.map((tool) => formatToolDescriptor(tool, false));
  const queryResultForClaude = formatToolDescriptor(input.queryResultTool, true);
  const queryResultForGeneric = formatToolDescriptor(input.queryResultTool, false);
  const includeCodeMode = input.codeModeTool !== undefined && input.permittedTools.length > 0;
  const codeModeForClaude =
    includeCodeMode && input.codeModeTool !== undefined
      ? formatToolDescriptor(input.codeModeTool, true)
      : undefined;
  const codeModeForGeneric =
    includeCodeMode && input.codeModeTool !== undefined
      ? formatToolDescriptor(input.codeModeTool, false)
      : undefined;

  if (!enabled) {
    return [
      ...directTools,
      ...(codeModeForGeneric !== undefined ? [codeModeForGeneric] : []),
      queryResultForGeneric,
    ];
  }

  const tier: HarnessMcpLoadingTier =
    input.mcpLoadingTier ??
    (isClaudeCodeClient(input.clientName)
      ? 'native_always_load'
      : input.clientName === ANTIGRAVITY_CLIENT_NAME
        ? 'native_lazy_list'
        : 'eager_needs_search');

  if (tier === 'native_always_load') {
    const claudeTools = input.permittedTools.map((tool) => formatToolDescriptor(tool, true));
    if (codeModeForClaude !== undefined) claudeTools.push(codeModeForClaude);
    claudeTools.push(queryResultForClaude);
    return claudeTools;
  }

  const deferredTools = input.permittedTools.filter((tool) => tool.alwaysLoad !== true);
  const alwaysLoadTools = input.permittedTools
    .filter((tool) => tool.alwaysLoad === true)
    .map((tool) => formatToolDescriptor(tool, false));

  if (tier === 'native_lazy_list') {
    const serializedBytes = Buffer.byteLength(JSON.stringify(directTools), 'utf8');
    if (
      deferredTools.length > 0 &&
      (alwaysLoadTools.length > 0 ||
        input.permittedTools.length > maxLazyListTools ||
        input.permittedTools.length > maxDirectTools ||
        serializedBytes >= maxDirectSchemaBytes)
    ) {
      return [
        ...alwaysLoadTools,
        buildSearchToolsDescriptor(deferredTools),
        MCP_CALL_TOOL_DESCRIPTOR,
        ...(codeModeForGeneric !== undefined ? [codeModeForGeneric] : []),
        queryResultForGeneric,
      ];
    }
    return [
      ...directTools,
      ...(codeModeForGeneric !== undefined ? [codeModeForGeneric] : []),
      queryResultForGeneric,
    ];
  }

  const serializedBytes = Buffer.byteLength(JSON.stringify(directTools), 'utf8');
  if (
    deferredTools.length > 0 &&
    (alwaysLoadTools.length > 0 ||
      input.permittedTools.length > maxDirectTools ||
      serializedBytes >= maxDirectSchemaBytes)
  ) {
    return [
      ...alwaysLoadTools,
      buildSearchToolsDescriptor(deferredTools),
      MCP_CALL_TOOL_DESCRIPTOR,
      ...(codeModeForGeneric !== undefined ? [codeModeForGeneric] : []),
      queryResultForGeneric,
    ];
  }

  return [
    ...directTools,
    ...(codeModeForGeneric !== undefined ? [codeModeForGeneric] : []),
    queryResultForGeneric,
  ];
}
