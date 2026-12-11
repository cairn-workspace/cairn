import { type ProjectColor, type ProjectIcon, projectIconOrAuto } from '@cairn/shared';
import { cn } from 'cn';
import { PROJECT_ICON_COMPONENTS } from './project-icon-map.js';

// A project's mark: the bare 20px glyph in the surrounding ink, never on a tile (OWN-2: a plate around an icon inside a
// card, row or menu reads as a shell inside a shell). Projects carry no colour (V11).
export function ProjectAvatar({
  name,
  icon,
  className,
}: {
  name?: string;
  tone?: number;
  icon?: ProjectIcon | null | undefined;
  color?: ProjectColor | null | undefined;
  className?: string;
}) {
  const resolved = projectIconOrAuto(icon, name);
  const auto = icon == null && resolved !== 'box';
  const Icon = PROJECT_ICON_COMPONENTS[resolved];
  return (
    <span
      aria-hidden="true"
      data-project-icon={resolved === 'box' && icon == null ? undefined : resolved}
      data-project-icon-auto={auto || undefined}
      data-project-type={resolved === 'box' && icon == null ? 'box' : undefined}
      className={cn(
        'project-avatar grid size-5 flex-none place-items-center text-content-secondary',
        className,
      )}
    >
      <Icon className="size-5" />
    </span>
  );
}
