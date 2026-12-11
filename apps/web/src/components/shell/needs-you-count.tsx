import { cn } from 'cn';
import { BadgeCount } from '../growth.js';

// The needs-you count (D1: a count takes the accent): an 18px capsule in --count-badge, the number in caption 600
// tabular figures, capped at 99+ (V34). The phone tab bar pins it to the 任务 tab's glyph; the sidebar puts it at the
// Coordinator row's end, and on the rail at the spiral's top right. One badge, one style (C1).
export function NeedsYouCount({
  count,
  testId = 'tasks-badge',
  className,
}: {
  count: number;
  testId?: string;
  className?: string;
}) {
  if (count <= 0) return null;
  return (
    <span
      data-testid={testId}
      className={cn(
        'grid h-4.5 min-w-4.5 flex-none place-items-center overflow-hidden rounded-full bg-(--count-badge) px-1 text-caption leading-none font-semibold tabular-nums text-(--count-badge-ink)',
        className,
      )}
    >
      <BadgeCount value={count} />
    </span>
  );
}
