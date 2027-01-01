type Plain = Record<string, unknown>;

const isPlain = (value: unknown): value is Plain =>
  typeof value === "object" && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;

const idOf = (value: unknown): string | null => (isPlain(value) && typeof value.id === "string" ? value.id : null);

/**
 * `next` with every part that equals `prev` replaced by the part of `prev` itself, so a view that read an unchanged
 * part is not drawn again. List items are matched by `id`, else by position.
 */
export function keepUnchanged<T>(prev: unknown, next: T): T {
  if (Object.is(prev, next)) return next;
  if (Array.isArray(prev) && Array.isArray(next)) {
    const byId = new Map(prev.flatMap((item) => (idOf(item) === null ? [] : [[idOf(item), item] as const])));
    const out = next.map((item, i) => keepUnchanged(byId.get(idOf(item)) ?? prev[i], item));
    const same = out.length === prev.length && out.every((item, i) => Object.is(item, prev[i]));
    return (same ? prev : out) as T;
  }
  if (isPlain(prev) && isPlain(next)) {
    const keys = Object.keys(next);
    let same = keys.length === Object.keys(prev).length;
    const out: Plain = {};
    for (const key of keys) {
      out[key] = keepUnchanged(prev[key], next[key]);
      if (!(key in prev) || !Object.is(out[key], prev[key])) same = false;
    }
    return (same ? prev : out) as T;
  }
  return next;
}
