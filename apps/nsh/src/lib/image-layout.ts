type Size = { width: number; height: number };

const PLACEHOLDER: Size = { width: 240, height: 150 };

export function fitImage(natural: Size | null, max: Size): Size {
  if (!natural || natural.width <= 0 || natural.height <= 0) {
    return { width: Math.min(PLACEHOLDER.width, max.width), height: Math.min(PLACEHOLDER.height, max.height) };
  }
  const scale = Math.min(1, max.width / natural.width, max.height / natural.height);
  return { width: Math.max(1, Math.round(natural.width * scale)), height: Math.max(1, Math.round(natural.height * scale)) };
}

export function fitImageRow(
  naturals: readonly (Size | null)[],
  row: { width: number; height: number; gap: number },
): Size[] {
  const ratios = naturals.map((n) => (n && n.height > 0 ? Math.min(3, Math.max(0.5, n.width / n.height)) : 1.4));
  const space = row.width - row.gap * (ratios.length - 1);
  const fitted = space / ratios.reduce((sum, r) => sum + r, 0);
  const height = Math.floor(Math.max(96, Math.min(row.height, fitted)));
  return ratios.map((r) => ({ width: Math.floor(height * r), height }));
}
