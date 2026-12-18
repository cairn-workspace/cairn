import { cn } from 'cn';
import { useRef } from 'react';
import type { Phase } from '../fixtures/records.js';
import { type EndPhase, isEndPhase, taskStatus } from '../phase.js';
import { type GlyphKind, StatusGlyph } from './status-glyph.js';

const QUIET_GLYPH = 'text-content-secondary';
const WAIT_GLYPH = { glyph: 'attention', ink: 'text-tint-wait-ink' } as const;
const RUN_GLYPH = { glyph: 'working', ink: 'text-tint-working-ink' } as const;

const IN_FLIGHT_GLYPH: Record<Exclude<Phase, EndPhase>, { glyph: GlyphKind; ink: string }> = {
  todo: { glyph: 'todo', ink: QUIET_GLYPH },
  queued: { glyph: 'todo', ink: QUIET_GLYPH },
  planning: RUN_GLYPH,
  building: RUN_GLYPH,
  confirm: WAIT_GLYPH,
  needs_input: WAIT_GLYPH,
  waiting_merge: WAIT_GLYPH,
};

export const taskGlyphOf = (phase: Phase) =>
  isEndPhase(phase) ? taskStatus(phase) : IN_FLIGHT_GLYPH[phase];

export function TaskGlyph({
  phase,
  label,
  className,
}: {
  phase: Phase;
  label?: string;
  className?: string;
}) {
  const { glyph, ink } = taskGlyphOf(phase);
  const sealed = useJustSealed(phase);
  return (
    <StatusGlyph
      kind={glyph}
      {...(label === undefined ? {} : { label })}
      className={cn('size-3.5 transition-colors duration-(--dur-fast)', ink, className)}
      draw={sealed}
    />
  );
}

const SEAL_MS = 1500;

function useJustSealed(phase: Phase): boolean {
  const seen = useRef(phase);
  const sealedAt = useRef<number | null>(null);
  const done = phase === 'done';
  if (seen.current !== phase) {
    sealedAt.current = done && seen.current !== 'done' ? Date.now() : null;
    seen.current = phase;
  }
  return done && sealedAt.current !== null && Date.now() - sealedAt.current < SEAL_MS;
}
