export const clamp = (value: number, low = 0, high = 1) => Math.min(high, Math.max(low, value));
export const span = (t: number, from: number, to: number) => clamp((t - from) / (to - from));
export const mix = (from: number, to: number, t: number) => from + (to - from) * t;

export function bezier(x1: number, y1: number, x2: number, y2: number): (t: number) => number {
  const at = (a: number, b: number, u: number) => 3 * a * u * (1 - u) ** 2 + 3 * b * u * u * (1 - u) + u ** 3;
  return (t) => {
    if (t <= 0 || t >= 1) return clamp(t);
    let low = 0;
    let high = 1;
    for (let i = 0; i < 18; i++) {
      const u = (low + high) / 2;
      if (at(x1, x2, u) < t) low = u;
      else high = u;
    }
    return at(y1, y2, (low + high) / 2);
  };
}
