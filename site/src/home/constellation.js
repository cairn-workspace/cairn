const glyphs = [
  ['0011100','0101010','1001001','1001101','1000001','0100010','0011100'],
  ['0110110','1001001','1000001','0100010','0010100','0001000'],
  ['0001000','0001000','0011100','1101011','0011100','0001000','0001000'],
  ['0111110','1000001','1100011','1010101','1001001','1000001','0111110'],
  ['00100','01010','10001','01010','00100'],
  ['0100010','0010100','0111110','1101011','1111111','0100010','1000001'],
  ['1000000','0100000','0010000','0100000','1001111'],
  ['1111111','1000001','1010101','1000001','1111111','0001000','0111110'],
  ['0000011','0001101','0110010','1011010','0110100','0010100','0001000'],
  ['0011000','0100100','1100110','1000001','0111110','0010100','0100010'],
  ['0110010','1001101','1010101','1001010','0110010'],
  ['01110','11011','10101','11011','01110'],
];
const colors = ['--sea', '--sunset', '--sky', '--marigold'];

const scenes = { 0: 'clock', 7: 'computer', 8: 'plane' };
const code = [[0, 5], [2, 4], [0, 3]];
const hands = [[0, -1], [1, -1], [1, 0], [1, 1], [0, 1], [-1, 1], [-1, 0], [-1, -1]];
const tick = [[-2, 0], [-1, 1], [0, 0], [1, -1], [2, -2]];
const reply = ['111111111', '100000001', '101010101', '100000001', '111111111', '001000000'];
const SCENE_FRAMES = 24;
const REST_FRAMES = 8;

function sceneCells(kind, step) {
  const cells = [];
  const add = (x, y) => cells.push([x, y]);
  if (kind === 'computer') {
    for (let x = -5; x <= 5; x++) for (const y of [-5, 3]) add(x, y);
    for (let y = -4; y <= 2; y++) for (const x of [-5, 5]) add(x, y);
    for (let x = -1; x <= 1; x++) add(x, 4);
    for (let x = -3; x <= 3; x++) add(x, 5);
    let typed = step;
    for (const [row, [indent, length]] of code.entries())
      for (let i = 0; i < length && typed > 0; i++, typed--) add(-3 + indent + i, row * 2 - 3);
  } else if (kind === 'clock') {
    for (let i = -2; i <= 2; i++) for (const edge of [-4, 4]) cells.push([i, edge], [edge, i]);
    for (const x of [-3, 3]) for (const y of [-3, 3]) add(x, y);
    if (step < 16) {
      const [dx, dy] = hands[Math.floor(step / 2)];
      for (let i = 0; i < 3; i++) add(dx * i, dy * i);
      add(0, -1);
      add(0, -2);
    } else for (const [x, y] of tick) add(x, y);
  } else {
    const flight = Math.min(5, Math.floor(step / 2));
    for (const [row, line] of glyphs[8].entries())
      for (let x = 0; x < line.length; x++)
        if (line[x] === '1') add(x - 3 + flight, row - 3 - flight);
    if (step >= 14)
      for (const [row, line] of reply.entries())
        for (let x = 0; x < line.length; x++) if (line[x] === '1') add(x - 6, row);
    else for (let i = 1; i < flight; i += 2) add(i - 5, 5 - i);
  }
  return cells;
}

export function constellation(canvas) {
  const context = canvas.getContext('2d');
  if (!context) return () => {};
  let palette;
  let time = 0;
  let frame = 0;
  let pointer;
  let gathering = false;
  let pull = 0;
  let acting = -1;
  let started = 0;
  let turn = 0;
  const section = canvas.closest('.start');
  section.addEventListener('pointermove', (event) => {
    if (event.pointerType !== 'mouse' || document.documentElement.classList.contains('paused')) return;
    gathering = Boolean(event.target?.closest?.('.downloadPair'));
    const bounds = canvas.getBoundingClientRect();
    pointer = {
      x: ((event.clientX - bounds.left) * canvas.width) / bounds.width,
      y: ((event.clientY - bounds.top) * canvas.height) / bounds.height,
    };
  });
  const release = () => {
    pointer = undefined;
    gathering = false;
  };
  section.addEventListener('pointerleave', release);
  section.addEventListener('pointercancel', release);
  function paint() {
    const width = canvas.width;
    const height = canvas.height;
    const narrow = canvas.clientWidth < 680;
    const count = narrow ? 2 * Math.min(10, Math.floor(width / 12)) : width < 175 ? 18 : 24;
    context.clearRect(0, 0, width, height);
    pull += ((gathering ? 1 : 0) - pull) * 0.4;
    const actors = [];
    for (let i = 0; i < count; i++) {
      const phase = i * 2.4 + frame / 6;
      const side = i < count / 2 ? -1 : 1;
      const arc = (i % (count / 2) + 0.5) / (count / 2);
      const angle = arc * Math.PI + 0.02 * Math.sin(phase / 2);
      const offset = narrow ? (arc - 0.5) * (width - 8) : (width / 2 - 11) * Math.cos(angle);
      const rise = narrow
        ? height / 2 - 17 + 8 * Math.sin(angle)
        : (height / 2 - 12) * Math.sin(angle);
      let x = Math.round(width / 2 + offset + (narrow ? 1 : 2) * Math.sin(phase));
      let y = Math.round(height / 2 + side * rise + (narrow ? 2 : 3) * Math.cos(phase));
      let proximity = 0;
      const index = (i * 5 + (side === 1 ? 2 : 0)) % glyphs.length;
      if (pointer) {
        const dx = x - pointer.x;
        const dy = y - pointer.y;
        const distance = Math.hypot(dx, dy);
        proximity = Math.max(0, 1 - distance / 24);
        const shift = scenes[index] ? 0 : (proximity * 5) / Math.max(5, distance);
        x = Math.min(width - 7, Math.max(7, x + Math.round(dx * shift)));
        y = Math.min(height - 7, Math.max(7, y + Math.round(dy * shift)));
      }
      if (!narrow && pull > 0.05) {
        const dx = width / 2 - x;
        const dy = height / 2 - y;
        const step = (pull * 9) / Math.hypot(dx, dy);
        x += Math.round(dx * step);
        y += Math.round(dy * step);
      }
      const shape = glyphs[index];
      const color = palette[(i + Math.floor(i / 5)) % colors.length];
      if (scenes[index]) actors.push({ i, x, y, kind: scenes[index], color, proximity });
      if (i === acting) continue;
      context.fillStyle = color;
      for (const [row, line] of shape.entries()) {
        for (let col = 0; col < line.length; col++) {
          if (line[col] === '0') continue;
          const pulse = 0.78 + Math.cos(phase + col * 0.4 - row * 0.5) * 0.22;
          context.globalAlpha = pulse + (1 - pulse) * proximity;
          context.fillRect(x + col - 3, y + row - 3, 1, 1);
        }
      }
      const sparkX = x + (i % 2 ? 1 : -1) * (narrow ? 4 : 6);
      const sparkY = y + Math.round(narrow ? side * 5 : 5 * Math.sin(phase / 2));
      context.globalAlpha = 0.6 + 0.36 * Math.sin(phase);
      context.fillRect(sparkX, sparkY, 1, 1);
      if (proximity > 0.4 || Math.cos(phase) > 0.2) {
        context.fillRect(sparkX - 1, sparkY, 3, 1);
        context.fillRect(sparkX, sparkY - 1, 1, 3);
      }
      if (narrow) continue;
      const trail = Math.floor(frame / 3 + i * 4) % 9;
      for (let step = 0; step < 6; step++) {
        const distance = 6 + step;
        const dx = Math.round(distance * Math.sin(angle));
        const dy = Math.round(-side * distance * Math.cos(angle));
        context.globalAlpha = 0.18 + 0.6 * Math.max(0, 1 - Math.abs(step - trail) / 3);
        context.fillRect(x + dx, y + dy + (step % 3 === 0 ? 1 : 0), 1, 1);
      }
    }
    act(actors, width, height);
  }
  function act(actors, width, height) {
    const near = actors
      .filter(({ proximity }) => proximity > 0.35)
      .sort((a, b) => b.proximity - a.proximity)[0];
    const current = actors.find(({ i }) => i === acting);
    if (near && near.i !== acting) {
      acting = near.i;
      started = frame;
    } else if (!near && (!current || frame - started >= SCENE_FRAMES)) {
      if (acting !== -1) {
        acting = -1;
        started = frame;
      } else if (frame - started >= REST_FRAMES && actors.length) {
        acting = actors[turn++ % actors.length].i;
        started = frame;
      }
    }
    const actor = actors.find(({ i }) => i === acting);
    if (!actor) return;
    context.globalAlpha = 1;
    context.fillStyle = actor.color;
    const x = Math.min(width - 10, Math.max(6, actor.x));
    const y = Math.min(height - 6, Math.max(9, actor.y));
    if (actor.kind !== 'plane') context.clearRect(x - 5, y - 5, 11, 11);
    for (const [dx, dy] of sceneCells(actor.kind, (frame - started) % SCENE_FRAMES))
      context.fillRect(x + dx, y + dy, 1, 1);
  }
  function refresh() {
    release();
    const style = getComputedStyle(canvas);
    palette = colors.map((name) => style.getPropertyValue(name));
    const cell = canvas.clientWidth < 350 ? 3 : canvas.clientWidth < 800 ? 4 : 5;
    canvas.width = Math.round(canvas.clientWidth / cell);
    canvas.height = Math.round(canvas.clientHeight / cell);
    paint();
  }
  new ResizeObserver(refresh).observe(canvas);
  refresh();
  return (dt) => {
    time += dt;
    const next = Math.floor(time / 125);
    if (frame === next && dt !== 0) return;
    frame = next;
    if (dt === 0) refresh();
    else paint();
  };
}
