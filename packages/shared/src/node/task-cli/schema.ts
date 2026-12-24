import { existsSync, readFileSync } from 'node:fs';
import { TASK_CLI_EXIT, TaskCliError } from './errors.js';

export type JsonSchemaObject = Record<string, unknown>;

export interface SchemaValidationResult {
  readonly valid: boolean;
  readonly parsed: unknown;
  readonly errors: readonly string[];
}

export function parseOutputSchema(spec: string): JsonSchemaObject {
  const trimmed = spec.trim();
  if (!trimmed) {
    throw new TaskCliError(
      '--output-schema cannot be empty.',
      TASK_CLI_EXIT.usage,
      'INVALID_SCHEMA',
    );
  }
  let raw = trimmed;
  if (!trimmed.startsWith('{') && existsSync(trimmed)) {
    try {
      raw = readFileSync(trimmed, 'utf8');
    } catch (error) {
      throw new TaskCliError(
        `Failed to read schema file ${trimmed}: ${error instanceof Error ? error.message : String(error)}`,
        TASK_CLI_EXIT.usage,
        'INVALID_SCHEMA',
      );
    }
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new TaskCliError(
      `Invalid JSON schema in --output-schema: ${trimmed}`,
      TASK_CLI_EXIT.usage,
      'INVALID_SCHEMA',
    );
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new TaskCliError(
      'JSON schema must be a JSON object.',
      TASK_CLI_EXIT.usage,
      'INVALID_SCHEMA',
    );
  }
  return parsed as JsonSchemaObject;
}

export function buildSchemaPromptInstruction(schema: JsonSchemaObject): string {
  return [
    'Return your final response as valid JSON conforming strictly to this JSON Schema:',
    '```json',
    JSON.stringify(schema, null, 2),
    '```',
  ].join('\n');
}

function extractJsonCandidate(
  text: string,
): { ok: true; value: unknown } | { ok: false; error: string } {
  const trimmed = text.trim();
  if (!trimmed) return { ok: false, error: 'Output is empty' };
  try {
    return { ok: true, value: JSON.parse(trimmed) };
  } catch {
    const fencedMatches = [...trimmed.matchAll(/```(?:json)?\s*\n([\s\S]*?)```/gi)];
    for (let i = fencedMatches.length - 1; i >= 0; i -= 1) {
      const candidate = fencedMatches[i]?.[1]?.trim();
      if (!candidate) continue;
      try {
        return { ok: true, value: JSON.parse(candidate) };
      } catch {}
    }
    const firstBrace = trimmed.indexOf('{');
    const lastBrace = trimmed.lastIndexOf('}');
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      try {
        return { ok: true, value: JSON.parse(trimmed.slice(firstBrace, lastBrace + 1)) };
      } catch {
        return { ok: false, error: 'Output does not contain valid JSON' };
      }
    }
    return { ok: false, error: 'Output does not contain valid JSON' };
  }
}

function matchesPrimitiveType(value: unknown, expected: string): boolean {
  if (expected === 'null') return value === null;
  if (expected === 'array') return Array.isArray(value);
  if (expected === 'object')
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  if (expected === 'integer') return typeof value === 'number' && Number.isInteger(value);
  if (expected === 'number') return typeof value === 'number' && Number.isFinite(value);
  return typeof value === expected;
}

function validateNode(
  schema: JsonSchemaObject,
  value: unknown,
  path: string,
  errors: string[],
): void {
  if ('const' in schema && JSON.stringify(value) !== JSON.stringify(schema.const)) {
    errors.push(`${path}: must equal ${JSON.stringify(schema.const)}`);
    return;
  }
  if (Array.isArray(schema.enum)) {
    const ok = schema.enum.some((entry) => JSON.stringify(entry) === JSON.stringify(value));
    if (!ok) {
      errors.push(`${path}: must be one of ${JSON.stringify(schema.enum)}`);
      return;
    }
  }
  if (typeof schema.type === 'string') {
    if (!matchesPrimitiveType(value, schema.type)) {
      errors.push(`${path}: expected ${schema.type}`);
      return;
    }
  } else if (Array.isArray(schema.type)) {
    const allowed = schema.type.filter((item): item is string => typeof item === 'string');
    if (allowed.length > 0 && !allowed.some((item) => matchesPrimitiveType(value, item))) {
      errors.push(`${path}: expected one of ${allowed.join('|')}`);
      return;
    }
  }
  if (typeof value === 'string') {
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      errors.push(`${path}: length must be >= ${schema.minLength}`);
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      errors.push(`${path}: length must be <= ${schema.maxLength}`);
    }
  }
  if (typeof value === 'number') {
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      errors.push(`${path}: must be >= ${schema.minimum}`);
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      errors.push(`${path}: must be <= ${schema.maximum}`);
    }
  }
  if (Array.isArray(value)) {
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      errors.push(`${path}: must have >= ${schema.minItems} items`);
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      errors.push(`${path}: must have <= ${schema.maxItems} items`);
    }
    if (schema.items && typeof schema.items === 'object' && !Array.isArray(schema.items)) {
      const itemSchema = schema.items as JsonSchemaObject;
      for (let i = 0; i < value.length; i += 1) {
        validateNode(itemSchema, value[i], `${path}[${i}]`, errors);
      }
    }
  }
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    const obj = value as Record<string, unknown>;
    if (Array.isArray(schema.required)) {
      for (const reqKey of schema.required) {
        if (typeof reqKey === 'string' && !(reqKey in obj)) {
          errors.push(`${path}: missing required property "${reqKey}"`);
        }
      }
    }
    const properties =
      schema.properties &&
      typeof schema.properties === 'object' &&
      !Array.isArray(schema.properties)
        ? (schema.properties as Record<string, unknown>)
        : null;
    if (properties !== null) {
      for (const [key, propSchema] of Object.entries(properties)) {
        if (
          key in obj &&
          propSchema &&
          typeof propSchema === 'object' &&
          !Array.isArray(propSchema)
        ) {
          validateNode(propSchema as JsonSchemaObject, obj[key], `${path}.${key}`, errors);
        }
      }
    }
    if (schema.additionalProperties === false) {
      const allowedKeys = new Set(properties ? Object.keys(properties) : []);
      for (const key of Object.keys(obj)) {
        if (!allowedKeys.has(key)) {
          errors.push(`${path}: unexpected property "${key}"`);
        }
      }
    }
  }
  if (Array.isArray(schema.anyOf)) {
    const branchMatched = schema.anyOf.some((branch) => {
      if (!branch || typeof branch !== 'object' || Array.isArray(branch)) return false;
      const branchErrors: string[] = [];
      validateNode(branch as JsonSchemaObject, value, path, branchErrors);
      return branchErrors.length === 0;
    });
    if (!branchMatched) errors.push(`${path}: did not match anyOf branches`);
  }
  if (Array.isArray(schema.oneOf)) {
    let matches = 0;
    for (const branch of schema.oneOf) {
      if (!branch || typeof branch !== 'object' || Array.isArray(branch)) continue;
      const branchErrors: string[] = [];
      validateNode(branch as JsonSchemaObject, value, path, branchErrors);
      if (branchErrors.length === 0) matches += 1;
    }
    if (matches !== 1) errors.push(`${path}: must match exactly one oneOf branch`);
  }
}

export function validateAgainstSchema(
  schema: JsonSchemaObject,
  rawOutput: string,
): SchemaValidationResult {
  const extracted = extractJsonCandidate(rawOutput);
  if (!extracted.ok) {
    return { valid: false, parsed: null, errors: [extracted.error] };
  }
  const errors: string[] = [];
  validateNode(schema, extracted.value, '$', errors);
  return { valid: errors.length === 0, parsed: extracted.value, errors };
}
