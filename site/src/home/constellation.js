const glyphs = [
  ['0011100','0100010','1000001','1001001','1000001','0100010','0011100'],
  ['0110110','1001001','1000001','0100010','0010100','0001000'],
  ['0001000','0001000','0011100','1101011','0011100','0001000','0001000'],
  ['0111110','1000001','1100011','1010101','1001001','1000001','0111110'],
  ['00100','01010','10001','01010','00100'],
  ['0100010','0010100','0111110','1101011','1111111','0100010','1000001'],
  ['1000000','0100000','0010000','0100000','1001111'],
  ['001100','010010','101101','101101','010010','001100'],
  ['010000','101110','010001','100010','011101','000010'],
  ['0011000','0100100','1100110','1000001','0111110','0010100','0100010'],
  ['0110010','1001101','1010101','1001010','0110010'],
  ['01110','11011','10101','11011','01110'],
];
const colors = ['--lagoon', '--sunset', '--sky', '--marigold'];

export function constellation(canvas) {
  const context = canvas.getContext('2d');
  if (!context) return () => {};
  let palette;
  let time = 0;
  let frame = 0;
  function paint() {
    const width = canvas.width;
    const height = canvas.height;
    const narrow = canvas.clientWidth < 680;
    const count = narrow ? 2 * Math.min(10, Math.floor(width / 12)) : width < 175 ? 18 : 24;
    context.clearRect(0, 0, width, height);
    for (let i = 0; i < count; i++) {
      const phase = i * 2.4 + frame / 6;
      const side = i < count / 2 ? -1 : 1;
      const arc = (i % (count / 2) + 0.5) / (count / 2);
      const angle = arc * Math.PI + 0.02 * Math.sin(phase / 2);
      const offset = narrow ? (arc - 0.5) * (width - 8) : (width / 2 - 11) * Math.cos(angle);
      const rise = narrow
        ? height / 2 - 17 + 8 * Math.sin(angle)
        : (height / 2 - 12) * Math.sin(angle);
      const x = Math.round(width / 2 + offset + (narrow ? 1 : 2) * Math.sin(phase));
      const y = Math.round(height / 2 + side * rise + (narrow ? 2 : 3) * Math.cos(phase));
      const shape = glyphs[(i * 5 + (side === 1 ? 2 : 0)) % glyphs.length];
      context.fillStyle = palette[(i + Math.floor(i / 5)) % colors.length];
      for (const [row, line] of shape.entries()) {
        for (let col = 0; col < line.length; col++) {
          if (line[col] === '0') continue;
          context.globalAlpha = 0.78 + Math.cos(phase + col * 0.4 - row * 0.5) * 0.22;
          context.fillRect(x + col - 3, y + row - 3, 1, 1);
        }
      }
      const sparkX = x + (i % 2 ? 1 : -1) * (narrow ? 4 : 6);
      const sparkY = y + Math.round(narrow ? side * 5 : 5 * Math.sin(phase / 2));
      context.globalAlpha = 0.6 + 0.36 * Math.sin(phase);
      context.fillRect(sparkX, sparkY, 1, 1);
      if (Math.cos(phase) > 0.2) {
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
  }
  function refresh() {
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
