const READY_WITHIN_MS = 30_000;
const LOOK_EVERY_MS = 100;

const frames = (doc) =>
  doc ? [doc, ...[...doc.querySelectorAll('iframe')].flatMap((f) => frames(f.contentDocument))] : [];

export function productWindow(root, onError) {
  const frame = root.querySelector('iframe');
  let ready = false;
  let playing = false;

  function tell() {
    if (!ready) return;
    frame.contentWindow.postMessage({ scene: playing ? 'play' : 'pause' }, location.origin);
    for (const doc of frames(frame.contentDocument))
      for (const motion of doc.getAnimations()) {
        if (!playing) motion.pause();
        else if (motion.playState === 'paused') motion.play();
      }
  }

  function look(since) {
    if (frame.contentDocument?.querySelector('#status')?.hidden) {
      ready = true;
      root.classList.add('live');
      tell();
    } else if (frame.contentDocument?.querySelector('#status button') || Date.now() - since >= READY_WITHIN_MS) {
      playing = false;
      frame.removeAttribute('src');
      onError();
    } else setTimeout(look, LOOK_EVERY_MS, since);
  }

  return {
    play(next) {
      if (next === playing) return;
      playing = next;
      if (playing && !frame.src) {
        frame.src = frame.dataset.src;
        look(Date.now());
      } else tell();
    },
  };
}
