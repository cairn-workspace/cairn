import type { CSSProperties, ReactElement } from 'react';
import {
  FRAME_STRIP_ROWS,
  frameStripAnimationName,
  frameStripKeyframes,
  type StrokeStrip,
  stripRows,
} from '../lib/frame-strip.js';

const ROWS = Array.from({ length: FRAME_STRIP_ROWS }, (_, row) => row);

const installedKeyframes = new Set<number>();

function ensureFrameStripKeyframes(columns: number): string {
  const head = typeof document === 'undefined' ? undefined : document.head;
  if (head !== undefined && !installedKeyframes.has(columns)) {
    const sheet = document.createElement('style');
    sheet.dataset.frameStrip = String(columns);
    sheet.textContent = frameStripKeyframes(columns);
    head.appendChild(sheet);
    installedKeyframes.add(columns);
  }
  return frameStripAnimationName(columns);
}

const rowArt = new WeakMap<StrokeStrip, ReactElement[]>();

function stripRowArt(strip: StrokeStrip): ReactElement[] {
  const cached = rowArt.get(strip);
  if (cached !== undefined) return cached;
  const columns = strip.frames.length / FRAME_STRIP_ROWS;
  const art = stripRows(strip).map((strokes, row) => (
    <svg
      key={row}
      aria-hidden="true"
      viewBox={`0 0 ${100 * columns} 100`}
      preserveAspectRatio="none"
      fill="none"
      stroke="currentColor"
      strokeWidth={strip.strokeWidth}
      strokeLinecap="round"
      strokeLinejoin="round"
      className="block size-full"
    >
      {strokes.map((stroke) => (
        <path
          key={stroke.key}
          d={stroke.d}
          transform={stroke.transform}
          pathLength={strip.pathLength}
          strokeDasharray={stroke.dasharray}
          strokeDashoffset={stroke.dashoffset}
          opacity={stroke.opacity}
        />
      ))}
    </svg>
  ));
  rowArt.set(strip, art);
  return art;
}

export function FrameStrip({
  strip,
  durationMs,
  'data-testid': testId,
}: {
  strip: StrokeStrip;
  durationMs: number;
  'data-testid'?: string;
}) {
  const art = stripRowArt(strip);
  const columns = strip.frames.length / FRAME_STRIP_ROWS;
  const animationName = ensureFrameStripKeyframes(columns);
  const style = { '--frame-cols': columns } as CSSProperties;
  return (
    <span aria-hidden="true" data-testid={testId} className="frame-strip" style={style}>
      {ROWS.map((row) => (
        <span
          key={row}
          className="frame-strip-row"
          style={{
            animationName,
            animationDuration: `${durationMs}ms`,
            animationDelay: `${(-((FRAME_STRIP_ROWS - row) % FRAME_STRIP_ROWS) * durationMs) / FRAME_STRIP_ROWS}ms`,
          }}
        >
          {art[row]}
        </span>
      ))}
    </span>
  );
}
