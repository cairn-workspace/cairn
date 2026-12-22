type Size = { width: number; height: number };

const PLACEHOLDER: Size = { width: 240, height: 150 };

export function fitImage(natural: Size | null, max: Size): Size {
  if (!natural || natural.width <= 0 || natural.height <= 0) {
    return { width: Math.min(PLACEHOLDER.width, max.width), height: Math.min(PLACEHOLDER.height, max.height) };
  }
  const scale = Math.min(1, max.width / natural.width, max.height / natural.height);
  return { width: Math.max(1, Math.round(natural.width * scale)), height: Math.max(1, Math.round(natural.height * scale)) };
}
