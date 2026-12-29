import { TOOL_NAMES } from '@cairn/shared';

export const NATIVE_TOOL_AUDIT_CALL_ID_PREFIX = 'native-acp-';
export const NATIVE_TOOL_AUDIT_MESSAGE_ID_PREFIX = 'chief-native-tool-';

const CAIRN_TOOL_NAMES: readonly string[] = Object.values(TOOL_NAMES);

export interface NativeToolAuditEntry {
  readonly id: string;
  readonly name: string;
  readonly arguments: unknown;
  readonly inputText: string;
  readonly result: unknown;
  readonly isError: boolean;
  readonly startAt: number;
  readonly endAt: number;
}

/**
 * Canonical ACP native tool calls (not MCP bridge cards, not aggregate progress
 * bubbles with colon-bearing ids) are persisted so native attempts are visible in
 * the thread and observable to evaluation.
 */
export function isNativeNonMcpToolCall(input: {
  readonly callId: string;
  readonly toolName: string;
  readonly isInlineQuestionTool: (toolName: string) => boolean;
}): boolean {
  const { callId, toolName } = input;
  if (callId === '' || callId.includes(':')) return false;
  if (toolName.trim() === '' || toolName.includes(' / ')) return false;
  if (toolName.startsWith('mcp__')) return false;
  if (CAIRN_TOOL_NAMES.includes(toolName)) return false;
  if (input.isInlineQuestionTool(toolName)) return false;
  return true;
}

function parseArguments(entry: NativeToolAuditEntry): unknown {
  if (entry.arguments !== undefined) {
    if (typeof entry.arguments === 'string') {
      try {
        return JSON.parse(entry.arguments);
      } catch {
        return entry.arguments;
      }
    }
    return entry.arguments;
  }
  if (entry.inputText !== '') {
    try {
      return JSON.parse(entry.inputText);
    } catch {
      return entry.inputText;
    }
  }
  return {};
}

export function buildNativeToolAuditCard(entry: NativeToolAuditEntry): {
  readonly messageId: string;
  readonly createdAt: number;
  readonly content: {
    readonly kind: 'toolcall';
    readonly call: {
      readonly id: string;
      readonly name: string;
      readonly arguments: unknown;
      readonly startedAt: number;
      readonly endedAt: number;
      readonly result?: unknown;
      readonly isError?: boolean;
    };
  };
} {
  return {
    messageId: `${NATIVE_TOOL_AUDIT_MESSAGE_ID_PREFIX}${entry.id}`,
    createdAt: Math.floor(entry.startAt),
    content: {
      kind: 'toolcall',
      call: {
        id: `${NATIVE_TOOL_AUDIT_CALL_ID_PREFIX}${entry.id}`,
        name: entry.name,
        arguments: parseArguments(entry),
        startedAt: Math.floor(entry.startAt),
        endedAt: Math.floor(entry.endAt),
        ...(entry.result !== undefined ? { result: entry.result } : {}),
        ...(entry.isError ? { isError: true as const } : {}),
      },
    },
  };
}
