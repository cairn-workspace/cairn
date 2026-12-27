// The line the pen draws from Cairn's screen to an agent when a task goes out.
const HEAD = 9;

export function errand(from, to, seed) {
  const lean = ((seed * 37) % 11) - 5;
  const drop = to.y - from.y;
  const n = (value) => value.toFixed(1);
  const line =
    `M${n(from.x)} ${n(from.y)}` +
    `C${n(from.x + lean)} ${n(from.y + drop * 0.55)} ${n(to.x - lean * 2)} ${n(to.y - drop * 0.55)} ${n(to.x)} ${n(to.y)}`;
  const head =
    `M${n(to.x - HEAD + lean * 0.2)} ${n(to.y - HEAD)}L${n(to.x)} ${n(to.y)}` +
    `L${n(to.x + HEAD)} ${n(to.y - HEAD + lean * 0.2)}`;
  return { line, head };
}
