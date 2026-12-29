// The line the pen draws from Cairn's screen to an agent when a task goes out.
const HEAD = 6;

// A centred partial row can be half a column out of step with the rows above it.
export function columnGap(first, second, target, columns) {
  const pitch = second.left - first.left;
  const edge = first.left + first.width / 2;
  const column = Math.min(columns - 2, Math.max(0, Math.floor((target - edge) / pitch)));
  return edge + (column + 0.5) * pitch;
}

export function errand(from, to, seed, gutter, handoff = false) {
  const lean = ((seed * 37) % 11) - 5;
  const n = (value) => value.toFixed(1);
  // Cross above the first row, then stay between columns until the last turn.
  const approach = gutter ? { x: gutter.x, y: gutter.top } : to;
  const bend = approach.y - from.y;
  let line =
    `M${n(from.x)} ${n(from.y)}` +
    `C${n(from.x + lean)} ${n(from.y + bend * 0.55)} ${n(approach.x - lean * 2)} ${n(approach.y - bend * 0.55)} ${n(approach.x)} ${n(approach.y)}`;
  if (gutter) {
    const x = gutter.x;
    const y = to.y - 22;
    line += `C${n(x + lean * 0.6)} ${n(gutter.top + 12)} ${n(x - lean * 0.6)} ${n(y - 12)} ${n(x)} ${n(y)}`;
    line += `C${n(x)} ${n(y + 11)} ${n(to.x)} ${n(y + 2)} ${n(to.x)} ${n(to.y)}`;
  }
  if (handoff) {
    const y = n(Math.min(from.y, to.y) - 28);
    line = `M${n(from.x)} ${n(from.y)}C${n(from.x)} ${y} ${n(to.x)} ${y} ${n(to.x)} ${n(to.y)}`;
  }
  const head =
    `M${n(to.x - HEAD + lean * 0.2)} ${n(to.y - HEAD)}L${n(to.x)} ${n(to.y)}` +
    `L${n(to.x + HEAD)} ${n(to.y - HEAD + lean * 0.2)}`;
  return { line, head };
}
