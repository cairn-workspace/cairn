// Pull nearby marks toward the pointer without moving the sentence or its hit targets.
export function inkOffset(dx, dy) {
  const distance = Math.hypot(dx, dy);
  if (distance >= 260) return '';
  const pull = (1 - distance / 260) ** 2;
  const x = dx * pull * 0.36;
  const y = dy * pull * 0.23;
  return `translate(${x}px, ${y}px) rotate(${x}deg) scale(${1 + pull * 0.28})`;
}

// Measure both drawings in page pixels. The plane's transforms use its own SVG coordinates.
export function itinerary(x, y, endX, endY, narrow) {
  const span = endX - x;
  const high = Math.max(26, y * 0.32);
  const mid = x + span * 0.48;
  const loop = Math.min(span / 9, 66);
  const base = high + loop;
  const turn = endX + (narrow ? 15 : -10);
  return [
    `M${x} ${y}`,
    `C${x + span * 0.15} ${high} ${mid - loop} ${base + loop} ${mid} ${base}`,
    `C${mid + loop} ${high} ${mid - loop} ${high - 10} ${mid - loop * 0.55} ${base}`,
    `C${mid} ${base + loop} ${turn} ${high - 16} ${turn} ${base + 12}`,
    `Q${turn + loop * 0.35} ${(base + endY) / 2} ${endX} ${endY}`,
  ].join(' ');
}

export function fly(start, trace) {
  const plane = start.querySelector('.send g');
  if (plane.getAnimations().some((animation) => animation.id === 'delivery')) return;
  const trail = start.querySelector('.airway path');
  const arrival = start.querySelector('.arrive g');
  const area = start.getBoundingClientRect();
  const origin = plane.getBoundingClientRect();
  const target = arrival.getBoundingClientRect();
  const x = origin.left - area.left + origin.width / 2;
  const y = origin.top - area.top + origin.height / 2;
  const endX = target.left - area.left + target.width / 2;
  const endY = target.top - area.top + target.height / 2;
  trail.setAttribute('d', itinerary(x, y, endX, endY, area.width <= 740));
  const length = trail.getTotalLength();
  const scale = plane.getScreenCTM().a;
  const frames = [];
  const ink = [];
  let angle = 0;
  for (let i = 0; i <= 100; i++) {
    const t = i / 100;
    const distance = length * (t * t * (3 - 2 * t));
    ink.push({
      offset: t,
      strokeDashoffset: 1 - distance / length,
      opacity: Math.min(0.77, t * 12, (1 - t) * 8),
    });
    const a = trail.getPointAtLength(distance);
    const b = trail.getPointAtLength(distance + 1);
    const heading = (Math.atan2(b.y - a.y, b.x - a.x) * 180) / Math.PI + 32;
    // Unwrap the tangent so the loop doesn't flip at ±180°.
    angle += ((heading - angle + 900) % 360) - 180;
    const size = 1 - 0.42 * Math.sin(t * Math.PI) - 0.85 * Math.max(0, (t - 0.83) / 0.17);
    frames.push({
      offset: t * 0.8,
      transform: `translate(${(a.x - x) / scale}px,${(a.y - y) / scale}px) rotate(${angle}deg) scale(${size})`,
      opacity: Math.min(1, (1 - t) * 12),
    });
  }
  frames.push({ offset: 0.84, transform: 'translate(-24px,14px) scale(.6)', opacity: 0 });
  frames.push({ offset: 1, transform: 'none', opacity: 1 });
  const duration = 2500;
  const flight = plane.animate(frames, { id: 'delivery', duration });
  const tail = trail.animate(ink, duration * 0.8);
  start.classList.add('sending');
  const note = arrival.animate(
    [
      { transform: 'none' },
      { transform: 'scale(.89) rotate(-6deg)' },
      { transform: 'scale(1.14) rotate(4deg)' },
      { transform: 'none' },
    ],
    { delay: 1750, duration: 550 },
  );
  const strokes = [
    trace(start.querySelector('.send .pink'), 300, 2130),
    trace(start.querySelector('.signature g path'), 890, 680),
    trace(start.querySelector('.signature > path'), 410, 1340),
    trace(start.querySelector('.arrive .pink'), 460, 1920),
  ];
  const cancel = () => {
    for (const animation of [flight, tail, note, ...strokes]) animation.cancel();
  };
  const done = () => {
    start.classList.remove('sending');
    window.removeEventListener('resize', cancel);
  };
  window.addEventListener('resize', cancel);
  flight.finished.then(done, done);
}
