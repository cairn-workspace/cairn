import { STORAGE_KEYS } from "./storage-keys";
interface HeightStorage {
  getItem(key: string): Promise<string | null>;
  setItem(key: string, value: string): Promise<void>;
}

const KEY = STORAGE_KEYS.PAGE_HEIGHTS;
const KEPT = 300;

export function createPageHeights(storage: HeightStorage) {
  let heights = new Map<string, number>();
  return {
    of: (id: string) => heights.get(id),
    async load() {
      const raw = await storage.getItem(KEY).catch(() => null);
      if (!raw) return;
      const saved = JSON.parse(raw) as [string, number][];
      heights = new Map([...saved, ...heights]);
    },
    async keep(id: string, height: number) {
      if (heights.get(id) === height) return;
      heights.delete(id);
      heights.set(id, height);
      heights = new Map([...heights].slice(-KEPT));
      await storage.setItem(KEY, JSON.stringify([...heights]));
    },
  };
}
