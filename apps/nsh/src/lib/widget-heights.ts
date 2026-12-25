import { STORAGE_KEYS } from "./storage-keys";
interface HeightStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
}

const KEY = STORAGE_KEYS.WIDGET_HEIGHTS;
const KEPT = 300;

function keyOf(html: string): string {
  let hash = 0x811c9dc5;
  for (let at = 0; at < html.length; at++) hash = Math.imul(hash ^ html.charCodeAt(at), 0x01000193);
  return `${html.length}-${(hash >>> 0).toString(36)}`;
}

export function createWidgetHeights(storage: HeightStorage) {
  let heights = new Map<string, number>();
  return {
    of: (html: string) => heights.get(keyOf(html)),
    async load() {
      const raw = await storage.getItem(KEY).catch(() => null);
      if (!raw) return;
      const saved = JSON.parse(raw) as [string, number][];
      heights = new Map([...saved, ...heights]);
    },
    async keep(html: string, height: number) {
      const id = keyOf(html);
      if (heights.get(id) === height) return;
      heights.delete(id);
      heights.set(id, height);
      heights = new Map([...heights].slice(-KEPT));
      await storage.setItem(KEY, JSON.stringify([...heights]));
    },
  };
}
