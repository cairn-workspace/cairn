export const BEATS = [
  ['typing', 3200],
  ['sent', 1200],
  ['dispatching', 1100],
  ['planned', 1700],
  ['working', 2600],
  ['changed', 2200],
  ['asked', 2600],
  ['opening', 1100],
  ['reading', 4400],
  ['choosing', 1700],
  ['merged', 3400],
];
export const RESTING = 8;

export function scene() {
  let beat = RESTING;
  let time = 0;
  return {
    beat: () => beat,
    typed: () => (beat === 0 ? Math.min(1, time / (BEATS[0][1] - 700)) : 0),
    start() {
      beat = 0;
      time = 0;
    },
    step(dt) {
      time += dt;
      if (time < BEATS[beat][1]) return;
      time = 0;
      beat = (beat + 1) % BEATS.length;
    },
  };
}

export const showing = (from, to, beat) => beat >= from && beat <= to;
