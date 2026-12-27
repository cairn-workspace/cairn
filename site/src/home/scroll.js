const clamp = (v) => Math.min(1, Math.max(0, v));

// Start each column a little later. Stacked drawings already enter separately.
export function progress(top, height, column = 0) {
  return clamp((1 - top / height - column * 0.075) / 0.38);
}

// The pen covers 95% of the distance in 150ms, even on high refresh displays.
export function follow(value, target, dt) {
  const next = target + (value - target) * Math.exp(-dt / 50);
  return Math.abs(next - target) < 0.001 ? target : next;
}

function sketch(svg) {
  const strokes = [...svg.querySelectorAll('path,.icon')].map((node) => {
    const icon = node.matches('.icon');
    const start = icon ? 700 : Number(node.closest('[data-after]')?.dataset.after ?? 0);
    const length = icon ? 400 : 900;
    if (!icon) node.style.strokeDasharray = '1 1.1';
    return { node, icon, start, length };
  });
  const duration = Math.max(...strokes.map(({ start, length }) => start + length));
  return (p) => {
    for (const { node, icon, start, length } of strokes) {
      const fraction = clamp((p * duration - start) / length);
      if (icon) node.style.opacity = fraction;
      else node.style.strokeDashoffset = 1.05 * (1 - fraction);
    }
  };
}

export function scrollArt() {
  const title = document.querySelector('.word-art');
  const product = document.querySelector('.product-window');
  const catalog = document.querySelector('#catalog');
  const drawings = [...document.querySelectorAll('.drawing')];
  const signature = document.querySelector('.signature');
  const parts = [];
  function track(read, paint) {
    parts.push({ read, paint, value: null });
  }
  track(
    () => 1 - clamp(scrollY / (innerHeight * 0.65)),
    (p) => {
      title.style.transform = `scale(${0.945 + p * 0.055})`;
    },
  );
  track(
    () => progress(product.parentElement.getBoundingClientRect().top, innerHeight),
    (p) => {
      product.style.transform = `scale(${0.966 + p * 0.034})`;
    },
  );
  drawings.forEach((svg, i) => {
    track(() => {
      const column = svg.parentElement.offsetTop === drawings[0].parentElement.offsetTop ? i : 0;
      return progress(svg.getBoundingClientRect().top, innerHeight, column);
    }, sketch(svg));
  });
  track(
    () => progress(signature.getBoundingClientRect().top, innerHeight * 1.06),
    sketch(signature),
  );
  let dispatch = 0;
  track(
    () => clamp((innerHeight - catalog.getBoundingClientRect().top + 80) / 230),
    (p) => {
      dispatch = p;
    },
  );

  let dirty = true;
  return {
    invalidate() {
      dirty = true;
    },
    paint(dt, still) {
      if (dirty || still) {
        for (const part of parts) part.target = still ? 1 : part.read();
        dirty = still;
      }
      let catchingUp = false;
      for (const part of parts) {
        if (part.value === part.target) continue;
        part.value =
          still || part.value === null ? part.target : follow(part.value, part.target, dt);
        part.paint(part.value);
        if (part.value !== part.target) catchingUp = true;
      }
      return { catchingUp, dispatch };
    },
  };
}
