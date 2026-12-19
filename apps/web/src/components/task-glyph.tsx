import { cn } from 'cn';
import { useRef } from 'react';
import type { Phase } from '../fixtures/records.js';
import { type EndPhase, isEndPhase, taskStatus } from '../phase.js';
import { type GlyphKind, StatusGlyph } from './status-glyph.js';
import { statusToneInk } from './ui/status-chip.js';

const IN_FLIGHT_GLYPH: Record<Exclude<Phase, EndPhase>, GlyphKind> = {
  todo: 'todo',
  queued: 'todo',
  planning: 'working',
  building: 'working',
  confirm: 'attention',
  needs_input: 'attention',
  waiting_merge: 'attention',
};

const TASK_GLYPH_BOX = 'relative inline-block size-3.5 flex-none select-none';

export function TaskGlyph({
  phase,
  label,
  onTint = false,
  className,
}: {
  phase: Phase;
  label?: string;
  onTint?: boolean;
  className?: string;
}) {
  const status = taskStatus(phase);
  const glyph = isEndPhase(phase) ? status.glyph : IN_FLIGHT_GLYPH[phase];
  const ink = statusToneInk(status.tone, onTint);
  const sealed = useJustSealed(phase);
  return (
    <StatusGlyph
      kind={glyph}
      {...(label === undefined ? {} : { label })}
      className={cn(TASK_GLYPH_BOX, 'transition-colors duration-(--dur-fast)', ink, className)}
      draw={sealed}
    />
  );
}

export function TaskGlyphSlot({ className }: { className?: string }) {
  return (
    <span
      aria-hidden="true"
      data-slot="task-glyph-slot"
      className={cn(TASK_GLYPH_BOX, className)}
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
