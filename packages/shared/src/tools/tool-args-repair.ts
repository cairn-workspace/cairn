import { jsonrepair } from 'jsonrepair';

export const INVALID_ARGUMENT_STREAK_CAP = 3;

const RECEIVED_MARKER = '\n\nReceived arguments:\n';
const MAX_RAW_ARGUMENT_CHARS = 256 * 1024;
const JSON_LITERAL_OR_NUMBER =
  /^(?:true|false|null|True|False|None|undefined|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?)$/;

export function argumentsErrorText(argumentsError: string): string | undefined {
  const index = argumentsError.indexOf(RECEIVED_MARKER);
  return index === -1 ? undefined : argumentsError.slice(index + RECEIVED_MARKER.length);
}

function parseObject(text: string): Record<string, unknown> | undefined {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return undefined;
    return parsed as Record<string, unknown>;
  } catch {
    return undefined;
  }
}

function quoteBareObjectValues(raw: string): string {
  return raw.replace(
    /("(?:[^"\\]|\\.)*"\s*:\s*)([^"'{[\s][^}]*?)(?=\s*(?:,\s*"(?:[^"\\]|\\.)*"\s*:|\}|$))/g,
    (full, prefix: string, val: string) => {
      const trimmed = val.trim();
      if (JSON_LITERAL_OR_NUMBER.test(trimmed)) return full;
      if (/^[+-]?\d*\.?\d+(?:[eE][+-]?\d+)?$/.test(trimmed)) {
        return `${prefix}${String(Number(trimmed))}`;
      }
      return `${prefix}${JSON.stringify(trimmed)}`;
    },
  );
}

export function repairToolCallArguments(raw: string): Record<string, unknown> | undefined {
  if (raw.length > MAX_RAW_ARGUMENT_CHARS) return undefined;
  const direct = parseObject(raw);
  if (direct !== undefined) return direct;
  try {
    return parseObject(jsonrepair(raw));
  } catch {
    try {
      return parseObject(jsonrepair(quoteBareObjectValues(raw)));
    } catch {
      return undefined;
    }
  }
}

type JsonObject = Record<string, unknown>;

interface ObjectShape {
  properties: JsonObject;
  required: readonly string[];
}

function isJsonObject(value: unknown): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function objectShape(schema: unknown): ObjectShape | undefined {
  if (!isJsonObject(schema) || schema.type !== 'object' || !isJsonObject(schema.properties))
    return undefined;
  const required = Array.isArray(schema.required)
    ? schema.required.filter((key): key is string => typeof key === 'string')
    : [];
  return { properties: schema.properties, required };
}

function itemShape(schema: unknown): ObjectShape | undefined {
  return isJsonObject(schema) && schema.type === 'array' ? objectShape(schema.items) : undefined;
}

function isWhole(item: JsonObject, required: readonly string[]): boolean {
  return required.every((key) => item[key] !== undefined);
}

function joinScatteredItems(
  items: readonly unknown[],
  required: readonly string[],
): readonly unknown[] {
  if (required.length === 0 || !items.every(isJsonObject)) return items;
  if (items.every((item) => isWhole(item, required))) return items;
  const joined: JsonObject[] = [];
  for (const item of items) {
    const last = joined.at(-1);
    if (last !== undefined && Object.keys(item).every((key) => !Object.hasOwn(last, key)))
      joined[joined.length - 1] = { ...last, ...item };
    else joined.push(item);
  }
  return joined.every((item) => isWhole(item, required)) ? joined : items;
}

function returnStrayItem(value: JsonObject, shape: ObjectShape, schema: unknown): JsonObject {
  if ((schema as JsonObject).additionalProperties === false) return value;
  const stray = Object.keys(value).filter((key) => !Object.hasOwn(shape.properties, key));
  if (stray.length === 0) return value;
  const lists = Object.keys(shape.properties).filter((name) => {
    const item = itemShape(shape.properties[name]);
    return (
      item !== undefined &&
      item.required.length > 0 &&
      Array.isArray(value[name]) &&
      stray.every((key) => Object.hasOwn(item.properties, key)) &&
      item.required.every((key) => stray.includes(key))
    );
  });
  const [list] = lists;
  if (list === undefined || lists.length !== 1) return value;
  const kept = Object.entries(value).filter(([key]) => !stray.includes(key));
  const item = Object.fromEntries(stray.map((key) => [key, value[key]]));
  return { ...Object.fromEntries(kept), [list]: [...(value[list] as unknown[]), item] };
}

export function repairScatteredToolArguments(value: unknown, schema: unknown): unknown {
  if (Array.isArray(value)) {
    const shape = itemShape(schema);
    if (shape === undefined) return value;
    const items = joinScatteredItems(value, shape.required).map((item) =>
      repairScatteredToolArguments(item, (schema as JsonObject).items),
    );
    return items.length === value.length && items.every((item, index) => item === value[index])
      ? value
      : items;
  }
  const shape = objectShape(schema);
  if (shape === undefined || !isJsonObject(value)) return value;
  let repaired = value;
  for (const [key, child] of Object.entries(value)) {
    if (!Object.hasOwn(shape.properties, key)) continue;
    const next = repairScatteredToolArguments(child, shape.properties[key]);
    if (next !== child) repaired = { ...repaired, [key]: next };
  }
  return returnStrayItem(repaired, shape, schema);
}
