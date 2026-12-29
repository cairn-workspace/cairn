import { isRecord } from '../record.js';

const KNOWN_TYPES = new Set(['string', 'number', 'integer', 'boolean', 'object', 'array', 'null']);
const MAX_DEPTH = 32;
const COMPOSITE_KEYS = ['anyOf', 'oneOf', 'allOf'] as const;
const NUMERIC_CONSTRAINT_KEYS = [
  'minimum',
  'maximum',
  'exclusiveMinimum',
  'exclusiveMaximum',
  'multipleOf',
] as const;
const STRING_CONSTRAINT_KEYS = ['minLength', 'maxLength', 'pattern'] as const;
const ARRAY_CONSTRAINT_KEYS = ['minItems', 'maxItems', 'uniqueItems'] as const;

function isJsonPrimitive(value: unknown): value is string | number | boolean | null {
  return (
    value === null ||
    typeof value === 'string' ||
    (typeof value === 'number' && Number.isFinite(value)) ||
    typeof value === 'boolean'
  );
}

function withDescription(
  node: Record<string, unknown>,
  description: unknown,
): Record<string, unknown> {
  return typeof description === 'string' ? { ...node, description } : node;
}

function decodePointerSegment(segment: string): string {
  return segment.replace(/~1/g, '/').replace(/~0/g, '~');
}

function resolveLocalJsonRef(root: Record<string, unknown>, ref: string): unknown {
  if (ref === '#') return root;
  if (!ref.startsWith('#/')) return undefined;
  const parts = ref.slice(2).split('/').map(decodePointerSegment);
  let cur: unknown = root;
  for (const part of parts) {
    if (!isRecord(cur) || !Object.hasOwn(cur, part)) return undefined;
    cur = cur[part];
  }
  return cur;
}

function inferTypeFromValues(values: readonly unknown[]): string | undefined {
  if (values.length === 0) return undefined;
  if (values.every((v) => typeof v === 'string')) return 'string';
  if (values.every((v) => typeof v === 'boolean')) return 'boolean';
  if (values.every((v) => typeof v === 'number' && Number.isInteger(v))) return 'integer';
  if (values.every((v) => typeof v === 'number' && Number.isFinite(v))) return 'number';
  if (values.every((v) => v === null)) return 'null';
  return undefined;
}

function resolveType(def: Record<string, unknown>): string {
  const raw = def.type;
  const usable = (Array.isArray(raw) ? raw : [raw]).filter(
    (entry): entry is string => typeof entry === 'string' && KNOWN_TYPES.has(entry),
  );
  const picked = usable.find((type) => type !== 'null') ?? usable[0];
  if (picked !== undefined) return picked;
  if (typeof def.properties === 'object' && def.properties !== null) return 'object';
  if (def.items !== undefined) return 'array';
  if (Array.isArray(def.enum)) {
    const inferred = inferTypeFromValues(def.enum.filter(isJsonPrimitive));
    if (inferred !== undefined) return inferred;
  }
  if ('const' in def && isJsonPrimitive(def.const)) {
    const inferred = inferTypeFromValues([def.const]);
    if (inferred !== undefined) return inferred;
  }
  return 'string';
}

function copyConstraints(
  target: Record<string, unknown>,
  source: Record<string, unknown>,
  type: string,
): Record<string, unknown> {
  const out: Record<string, unknown> = { ...target };
  if (Array.isArray(source.enum)) {
    const primitives = source.enum.filter(isJsonPrimitive);
    if (primitives.length > 0) out.enum = primitives;
  }
  if ('const' in source && isJsonPrimitive(source.const)) {
    out.const = source.const;
  }
  if (type === 'number' || type === 'integer') {
    for (const key of NUMERIC_CONSTRAINT_KEYS) {
      const val = source[key];
      if (typeof val === 'number' && Number.isFinite(val)) out[key] = val;
    }
  }
  if (type === 'string') {
    for (const key of STRING_CONSTRAINT_KEYS) {
      const val = source[key];
      if (key === 'pattern') {
        if (typeof val === 'string') out[key] = val;
      } else if (typeof val === 'number' && Number.isInteger(val) && val >= 0) {
        out[key] = val;
      }
    }
  }
  if (type === 'array') {
    for (const key of ARRAY_CONSTRAINT_KEYS) {
      const val = source[key];
      if (key === 'uniqueItems') {
        if (typeof val === 'boolean') out[key] = val;
      } else if (typeof val === 'number' && Number.isInteger(val) && val >= 0) {
        out[key] = val;
      }
    }
  }
  return out;
}

function sanitizeNode(
  node: unknown,
  depth: number,
  root: Record<string, unknown>,
  seenRefs: ReadonlySet<string>,
): Record<string, unknown> {
  if (depth > MAX_DEPTH || !isRecord(node)) return { type: 'string' };
  if (typeof node.$ref === 'string') {
    const ref = node.$ref;
    if (!seenRefs.has(ref)) {
      const target = resolveLocalJsonRef(root, ref);
      if (isRecord(target)) {
        const nextSeen = new Set(seenRefs);
        nextSeen.add(ref);
        const resolved = sanitizeNode(target, depth + 1, root, nextSeen);
        return typeof node.description === 'string'
          ? { ...resolved, description: node.description }
          : resolved;
      }
    }
  }
  for (const key of COMPOSITE_KEYS) {
    const branches = node[key];
    if (Array.isArray(branches)) {
      const first = branches.find(isRecord);
      if (first !== undefined) {
        const resolved = sanitizeNode(first, depth + 1, root, seenRefs);
        return typeof node.description === 'string' && typeof resolved.description !== 'string'
          ? { ...resolved, description: node.description }
          : resolved;
      }
    }
  }
  const type = resolveType(node);
  if (type === 'object') {
    const sanitized: Record<string, unknown> = { type: 'object' };
    if (isRecord(node.properties)) {
      sanitized.properties = Object.fromEntries(
        Object.entries(node.properties).map(([key, sub]) => [
          key,
          sanitizeNode(sub, depth + 1, root, seenRefs),
        ]),
      );
      const required = Array.isArray(node.required)
        ? node.required.filter((entry): entry is string => typeof entry === 'string')
        : [];
      if (required.length > 0) sanitized.required = required;
    }
    if (typeof node.additionalProperties === 'boolean') {
      sanitized.additionalProperties = node.additionalProperties;
    } else if (isRecord(node.additionalProperties)) {
      sanitized.additionalProperties = sanitizeNode(
        node.additionalProperties,
        depth + 1,
        root,
        seenRefs,
      );
    }
    return withDescription(sanitized, node.description);
  }
  if (type === 'array') {
    const arrNode = copyConstraints(
      { type: 'array', items: sanitizeNode(node.items, depth + 1, root, seenRefs) },
      node,
      'array',
    );
    return withDescription(arrNode, node.description);
  }
  return withDescription(copyConstraints({ type }, node, type), node.description);
}

export function toolStringSchema(description: string): { type: 'string'; description: string } {
  return { type: 'string', description };
}

export function toolArraySchema(
  items: unknown,
  description: string,
): { type: 'array'; items: unknown; description: string } {
  return { type: 'array', items, description };
}

export function toolObjectSchema(
  properties: Record<string, unknown>,
  required: string[] = [],
): { type: 'object'; properties: Record<string, unknown>; required?: string[] } {
  return {
    type: 'object',
    properties,
    ...(required.length > 0 ? { required } : {}),
  };
}

export function sanitizeToolParameters(inputSchema: unknown): Record<string, unknown> | undefined {
  if (inputSchema === undefined || inputSchema === null) return undefined;
  if (!isRecord(inputSchema)) return { type: 'object' };
  const node = sanitizeNode(inputSchema, 0, inputSchema, new Set());
  return node.type === 'object' ? node : { type: 'object' };
}
