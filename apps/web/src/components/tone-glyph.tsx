import { cn } from 'cn';
import { ACCENT_INK } from '../phase.js';
import { type GlyphKind, StatusGlyph } from './status-glyph.js';
import type { StoneTone } from './tone.js';
import { statusToneInk } from './ui/status-chip.js';

const TONE_GLYPH: Record<Exclude<StoneTone, 'working'>, { kind: GlyphKind; ink: string }> = {
  waiting: { kind: 'half', ink: ACCENT_INK },
  failed: { kind: 'failed', ink: 'text-destructive' },
  review: { kind: 'three-quarter', ink: ACCENT_INK },
  idle: { kind: 'ring', ink: 'text-content-secondary' },
  resolved: { kind: 'done', ink: 'text-content-faint' },
};

export function ToneGlyph({
  tone,
  still = false,
  className,
}: {
  tone: StoneTone;
  still?: boolean;
  className?: string;
}) {
  if (tone === 'working') {
    return (
      <StatusGlyph
        kind="working"
        className={cn(
          statusToneInk('running'),
          still && '[&_.glyph-working]:animate-none',
          className,
        )}
      />
    );
  }
  const { kind, ink } = TONE_GLYPH[tone];
  return <StatusGlyph kind={kind} className={cn(ink, className)} />;
}
