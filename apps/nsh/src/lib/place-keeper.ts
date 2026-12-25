const SETTLE_MS = 700;

export function createPlaceKeeper(scroll: { at: () => number; moveTo: (y: number) => void }) {
  let loads = 0;
  let height = 0;
  return {
    async during(load: () => Promise<unknown>) {
      loads++;
      await load();
      setTimeout(() => {
        loads--;
      }, SETTLE_MS);
    },
    measured(next: number) {
      const grown = next - height;
      const known = height > 0;
      height = next;
      if (loads > 0 && known && grown > 0) scroll.moveTo(scroll.at() + grown);
    },
  };
}
