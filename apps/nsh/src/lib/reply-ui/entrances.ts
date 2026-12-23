export function drawingEntrances(duration: number) {
  const born = new Map<string, number>();
  let newest = Number.NEGATIVE_INFINITY;
  return {
    shown(path: string, now: number): number {
      if (!born.has(path)) {
        born.set(path, now);
        newest = now;
      }
      const part = duration > 0 ? Math.min(1, (now - born.get(path)!) / duration) : 1;
      return 1 - (1 - part) ** 2;
    },
    moving: (now: number) => now - newest < duration,
    started: () => born.size > 0,
  };
}
