import type { TaskRelationLink } from '../../board/tasks-sections.js';
import { useI18n } from '../../i18n/provider.js';
import { Button } from '../ui/button.js';

export function TaskRelationLine({
  links,
  onOpenThread,
}: {
  links: readonly TaskRelationLink[];
  onOpenThread: (id: string) => void;
}) {
  const { t } = useI18n();
  if (links.length === 0) return null;
  return (
    <div
      data-slot="task-relation-line"
      className="relative -mt-1.5 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-0.5 pr-2.5 pb-1.5 pl-10.5 text-ui leading-5 text-content-secondary"
    >
      <span
        aria-hidden
        className="absolute -top-1 left-4.5 h-4 w-4 rounded-bl-(--radius-control) border-b border-l border-(--tree-line)"
      />
      {links.map((link, index) => {
        const text = t(link.label.key, link.label.params);
        const targetId = link.todoId;
        return (
          <span key={`${link.kind}:${targetId ?? index}`} className="contents">
            {index > 0 && <span aria-hidden="true">{'·'}</span>}
            {targetId === null ? (
              <span data-slot="task-relation-label" className="min-w-0 truncate tabular-nums">
                {text}
              </span>
            ) : (
              <Button
                variant="link"
                data-slot="task-relation-link"
                onClick={() => onOpenThread(targetId)}
                className="relative h-auto min-h-6 max-w-full min-w-0 justify-start rounded-(--radius-tile) px-0 py-0 text-left text-ui font-normal leading-5 text-content-secondary no-underline underline-offset-4 decoration-1 after:absolute after:-inset-x-1 after:-inset-y-1 hover:text-foreground hover:underline focus-visible:text-foreground focus-visible:underline pointer-coarse:min-h-11"
              >
                <span className="truncate tabular-nums">{text}</span>
              </Button>
            )}
          </span>
        );
      })}
    </div>
  );
}
