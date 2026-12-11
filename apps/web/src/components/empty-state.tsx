import { cn } from 'cn';
import type { ComponentType, ReactNode, SVGProps } from 'react';
import { Button } from './ui/button.js';
import { DIALOG_BUTTON } from './ui/dialog-shell.js';
import { Empty, EmptyContent, EmptyHeader, EmptyMedia } from './ui/empty.js';

type EmptyStateIcon = ComponentType<SVGProps<SVGSVGElement>>;

interface EmptyStateAction {
  label: string;
  onClick?: () => void;
  disabled?: boolean;
  testId?: string;
}

// The one page-level empty state: a bare 32px glyph, a `text-ui` 500 title the size of the text around it, an optional
// `text-ui` description, one primary capsule with at most one secondary capsule on its left, and an optional centred
// hint line (a page's footnote goes here while the page is empty). Everything centres on one axis (OWN-4).
export interface EmptyStateProps {
  icon?: EmptyStateIcon;
  media?: ReactNode;
  title: ReactNode;
  description?: ReactNode;
  action?: EmptyStateAction;
  secondaryAction?: EmptyStateAction;
  hint?: { icon?: EmptyStateIcon; text: ReactNode };
  className?: string;
  testId?: string;
}

export function EmptyState({
  icon: Icon,
  media,
  title,
  description,
  action,
  secondaryAction,
  hint,
  className,
  testId,
}: EmptyStateProps) {
  const HintIcon = hint?.icon;
  const glyph = media ?? (Icon != null ? <Icon className="size-8" /> : null);
  const actions = [secondaryAction, action].filter((a) => a != null);
  return (
    <Empty data-testid={testId} className={className}>
      <EmptyHeader className="gap-1">
        {glyph != null && <EmptyMedia className="mb-3 text-icon">{glyph}</EmptyMedia>}
        <h2 className="m-0 text-ui font-medium text-balance text-foreground">{title}</h2>
        {description != null && (
          <p className="m-0 max-w-80 text-ui text-balance text-content-secondary">{description}</p>
        )}
      </EmptyHeader>
      {(actions.length > 0 || hint != null) && (
        <EmptyContent className="gap-2">
          {actions.length > 0 && (
            <div className="flex flex-wrap items-center justify-center gap-2">
              {actions.map((a) => (
                <Button
                  key={a.label}
                  variant={a === action ? 'primary' : 'secondary'}
                  className={cn(DIALOG_BUTTON, 'pointer-coarse:h-11')}
                  data-testid={a.testId}
                  disabled={a.disabled}
                  onClick={a.onClick}
                >
                  {a.label}
                </Button>
              ))}
            </div>
          )}
          {hint != null && (
            <p className="m-0 max-w-80 text-center text-ui text-balance text-content-secondary">
              {HintIcon != null && (
                <HintIcon
                  className="mr-1 inline-block size-3 align-text-bottom text-content-faint"
                  strokeWidth={1.75}
                />
              )}
              {hint.text}
            </p>
          )}
        </EmptyContent>
      )}
    </Empty>
  );
}
