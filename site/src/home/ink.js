const clamp = (x) => Math.max(0, Math.min(1, x));
const smooth = (x) => x * x * (3 - 2 * x);

export function wheelFollow(enabled) {
  let frame = 0,
    target = 0,
    position = 0,
    last = 0;
  function stop() {
    cancelAnimationFrame(frame);
    frame = 0;
  }
  function follow(now) {
    frame = 0;
    if (!enabled() || Math.abs(window.scrollY - position) > 1) return;
    const time = Math.max(0, Math.min(64, now - last));
    last = now;
    const gap = target - position;
    position += gap * (1 - Math.exp(-time / 115));
    if (Math.abs(gap) < 0.8) position = target;
    scrollTo({ top: position, behavior: 'instant' });
    if (position !== target) frame = requestAnimationFrame(follow);
  }
  function wheel(e) {
    if (
      !enabled() ||
      !e.cancelable ||
      e.defaultPrevented ||
      e.ctrlKey ||
      e.metaKey ||
      e.shiftKey ||
      e.altKey ||
      !e.deltaY ||
      Math.abs(e.deltaX) > Math.abs(e.deltaY) ||
      e.target.closest('dialog,pre,textarea,select,[contenteditable]')
    ) {
      stop();
      return;
    }
    const pixels = e.deltaY * (e.deltaMode === 1 ? 18 : e.deltaMode === 2 ? innerHeight : 1);
    if (!frame || Math.abs(scrollY - position) > 1 || pixels * (target - position) < 0) {
      stop();
      position = target = scrollY;
      last = performance.now() - 8;
    }
    const max = document.documentElement.scrollHeight - innerHeight;
    target = Math.min(max, Math.max(0, target + pixels));
    if (position === target) return;
    e.preventDefault();
    if (!frame) frame = requestAnimationFrame(follow);
  }
  document.addEventListener('visibilitychange', stop);
  addEventListener('wheel', wheel, { passive: false });
  for (const event of [
    'pointerdown',
    'touchstart',
    'keydown',
    'hashchange',
    'popstate',
    'resize',
    'pagehide',
  ])
    addEventListener(event, stop, { passive: true });
}

// Resample the four pen strokes in the title onto the two curves in Cairn's mark.
function points(node, transform) {
  return node
    .getAttribute('d')
    .match(/M[^M]+/g)
    .map((d) => {
      const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
      path.setAttribute('d', d);
      const length = path.getTotalLength();
      return (p) => path.getPointAtLength(length * p).matrixTransform(transform);
    });
}

export function foldTitle(enabled) {
  const word = document.querySelector('.word-art');
  const mark = document.querySelector('header .mark svg');
  const header = document.querySelector('header');
  const original = word.querySelector('g');
  const strokes = original
    .querySelector('path')
    .getAttribute('d')
    .match(/M[^M]+/g);
  const folded = original.cloneNode(false);
  folded.style.display = 'none';
  word.append(folded);
  const source = points(
    word.querySelector('path'),
    word.querySelector('g').transform.baseVal.consolidate().matrix,
  );
  const nib = mark.querySelector('path');
  const brand = points(nib, mark.createSVGMatrix());
  const size = mark.viewBox.baseVal.width;
  const thickness = Number(nib.getAttribute('stroke-width')) / size;
  const box = word.viewBox.baseVal;
  const paths = strokes.map((d, i) => {
    const path = document.createElementNS(word.namespaceURI, 'path');
    path.setAttribute('d', d);
    path.setAttribute('pathLength', '1');
    folded.append(path);
    if (i >= brand.length) return { path };
    const count = [144, 192][i];
    const samples = Array.from({ length: count + 1 }, (_, j) => {
      const a = source[i](j / count);
      const b = brand[i](j / count);
      return [(a.x - box.x) / box.width, (a.y - box.y) / box.height, b.x / size, b.y / size];
    });
    return { path, samples };
  });
  // Keep the actual curves, including the initial handwriting animation, on the page.
  // Only split into strokes when the crossbar starts withdrawing.
  const layout = word.parentElement;
  const heading = word.closest('h1');
  const inline = matchMedia('(min-width: 741px)');
  const action = document.querySelector('.hero .cta');
  const weight = parseFloat(getComputedStyle(word).strokeWidth);
  let raf = 0;
  function paint() {
    raf = 0;
    const rect = layout.getBoundingClientRect(),
      dest = mark.getBoundingClientRect();
    const y = rect.top + scrollY;
    const p = clamp(scrollY / (y + rect.height * 0.58));
    header.classList.toggle('compact', scrollY > 60);
    header.classList.toggle(
      'has-download',
      action.getBoundingClientRect().bottom < header.offsetHeight + 12,
    );
    const animate = enabled();
    // Let the type clear the path before the signature crosses the same line.
    const travel = inline.matches ? smooth(clamp((p - 0.28) / 0.72)) : smooth(p);
    heading.style.setProperty('--title-exit', animate && inline.matches ? smooth(clamp(p / 0.31)) : 0);
    const active = animate && p > 0 && p < 1;
    const split = active && p >= 0.33;
    original.style.display = split ? 'none' : '';
    folded.style.display = split ? '' : 'none';
    word.classList.toggle('flight', active);
    word.style.visibility = animate && p === 1 ? 'hidden' : '';
    // Only the travelling strokes occupy the mark until they reach the wordmark.
    header.style.setProperty(
      '--word-shift',
      animate ? 1 - smooth(clamp((p - 0.47) / 0.31)) : Number(p < 1),
    );
    header.classList.toggle('landed', p === 1);
    if (!active) {
      word.style.transform = '';
      return;
    }
    const t = smooth(p),
      morph = smooth(clamp((p - 0.58) / 0.2));
    const w =
      (rect.width * (1 - t) + dest.width * t) * (1 - morph) +
      (dest.width + rect.height * 0.56 * (1 - t)) * morph;
    const h = (rect.height * (1 - t) + dest.height * t) * (1 - morph) + w * morph;
    const left = rect.left + (dest.left - rect.left) * travel;
    const above = dest.top + dest.height + 16;
    const top =
      y +
      (above - y) * smooth(clamp(p / 0.82)) +
      (dest.top - above) * smooth(clamp((p - 0.82) / 0.18));
    word.style.transform = `translate3d(${left - rect.left}px,${top - rect.top}px,0) scale(${w / rect.width},${h / rect.height})`;
    if (!split) return;

    const sourceTransform = original.getAttribute('transform');
    const lineWidth = weight + (thickness * box.width - weight) * morph;
    const stretch = box.height / box.width;
    folded.setAttribute('transform', `translate(${box.x} ${box.y}) scale(1 ${(stretch * w) / h})`);
    folded.style.strokeWidth = lineWidth;
    for (const [index, { path, samples }] of paths.entries()) {
      if (!samples || morph === 0) {
        path.setAttribute('transform', `translate(${-box.x} ${-box.y}) ${sourceTransform}`);
        path.setAttribute('d', strokes[index]);
        if (!samples) {
          const retract = index === 3 ? clamp((p - 0.33) / 0.1) : clamp((p - 0.38) / 0.2);
          path.style.strokeDasharray = '1 1.1';
          path.style.strokeDashoffset = 1.05 * retract;
          path.style.opacity = 1 - clamp((retract - 0.88) / 0.12);
        }
        continue;
      }
      path.removeAttribute('transform');
      path.setAttribute(
        'd',
        samples
          .map(
            ([ax, ay, bx, by], i) =>
              (i ? 'L' : 'M') +
              ((ax + (bx - ax) * morph) * box.width).toFixed(3) +
              ' ' +
              (((ay + (by - ay) * morph) * box.width * h) / w).toFixed(3),
          )
          .join(''),
      );
    }
  }
  function schedule() {
    if (!raf) raf = requestAnimationFrame(paint);
  }
  new ResizeObserver(schedule).observe(word);
  new MutationObserver(schedule).observe(document.documentElement, { attributeFilter: ['class'] });
  addEventListener('scroll', schedule, { passive: true });
  addEventListener('resize', schedule);
  paint();
}
