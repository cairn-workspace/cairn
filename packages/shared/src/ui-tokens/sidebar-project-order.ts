export const SIDEBAR_PROJECT_ORDER_KEY = 'cairn.sidebar-project-order';

export function applySidebarProjectOrder<T extends { id: string }>(
  items: readonly T[],
  order: readonly string[],
): T[] {
  if (order.length === 0 || items.length <= 1) return [...items];
  const rank = new Map<string, number>();
  for (let i = 0; i < order.length; i += 1) {
    const id = order[i];
    if (id !== undefined) rank.set(id, i);
  }
  return [...items]
    .map((item, index) => ({ item, index, pos: rank.get(item.id) }))
    .sort((a, b) => {
      if (a.pos !== undefined && b.pos !== undefined) return a.pos - b.pos;
      if (a.pos !== undefined) return -1;
      if (b.pos !== undefined) return 1;
      return a.index - b.index;
    })
    .map((entry) => entry.item);
}
