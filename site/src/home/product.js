import { scene, showing } from './scene.js';

const AIMS = { 6: 'report', 7: 'report', 8: 'merge' };

export function product(app) {
  const play = scene();
  const parts = [...app.querySelectorAll('[data-from]')].map((node) => ({
    node,
    from: Number(node.dataset.from),
    to: Number(node.dataset.to),
  }));
  const draft = app.querySelector('.draft');
  const words = [...draft.dataset.text];
  const pointer = app.querySelector('.pointer');
  let drawn = -1;
  let started = false;

  function aim(beat) {
    const target = AIMS[beat] && app.querySelector(`[data-aim="${AIMS[beat]}"]:not([hidden])`);
    const box = target?.getBoundingClientRect();
    if (!box?.width) {
      if (!AIMS[beat]) pointer.classList.remove('near');
      return;
    }
    const room = app.getBoundingClientRect();
    pointer.classList.add('near');
    pointer.style.translate = `${box.left - room.left + box.width * 0.55}px ${box.top - room.top + box.height * 0.6}px`;
  }

  function render() {
    const beat = play.beat();
    if (beat === 0) draft.textContent = words.slice(0, Math.round(words.length * play.typed())).join('');
    if (beat === drawn) return;
    drawn = beat;
    app.dataset.beat = String(beat);
    for (const { node, from, to } of parts) node.hidden = !showing(from, to, beat);
    aim(beat);
  }

  return {
    step(dt) {
      if (!started) {
        started = true;
        play.start();
      }
      play.step(dt);
      render();
    },
  };
}
