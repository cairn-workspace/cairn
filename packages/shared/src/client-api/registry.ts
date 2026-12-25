import { CONVERSATION_API_OPS } from './ops-conversations.js';
import { MEMORY_API_OPS } from './ops-memories.js';
import { META_AND_WORKSPACE_API_OPS } from './ops-meta.js';
import { TODO_AND_PROJECT_API_OPS } from './ops-todos.js';
import type {
  CairnApiOpDef,
  CairnApiTransport,
  CairnOpInput,
  CairnRequestContext,
} from './types.js';

export const CAIRN_API_OPS: readonly CairnApiOpDef[] = [
  ...CONVERSATION_API_OPS,
  ...TODO_AND_PROJECT_API_OPS,
  ...META_AND_WORKSPACE_API_OPS,
  ...MEMORY_API_OPS,
];

export const CAIRN_API_OP_BY_ID: ReadonlyMap<string, CairnApiOpDef> = new Map(
  CAIRN_API_OPS.map((op) => [op.id, op]),
);

export function listCliApiOps(ops: readonly CairnApiOpDef[] = CAIRN_API_OPS): CairnApiOpDef[] {
  return ops.filter((op) => op.uiOnly !== true);
}

export function listCliApiDomains(ops: readonly CairnApiOpDef[] = CAIRN_API_OPS): string[] {
  const seen = new Set<string>();
  for (const op of listCliApiOps(ops)) {
    seen.add(op.domain);
  }
  return [...seen].sort();
}

export const CAIRN_API_CLI_DOMAINS: ReadonlySet<string> = new Set(listCliApiDomains());

export function findCliApiOp(
  domain: string,
  action: string,
  ops: readonly CairnApiOpDef[] = CAIRN_API_OPS,
): CairnApiOpDef | undefined {
  return ops.find((op) => op.uiOnly !== true && op.domain === domain && op.action === action);
}

export function invokeCairnApiOp<T = unknown>(
  transport: CairnApiTransport,
  op: CairnApiOpDef,
  input: CairnOpInput,
  ctx?: CairnRequestContext,
): Promise<T> {
  const path = op.buildPath(input);
  const body = op.buildBody ? op.buildBody(input, ctx) : undefined;
  return body === undefined ? transport<T>(op.method, path) : transport<T>(op.method, path, body);
}
