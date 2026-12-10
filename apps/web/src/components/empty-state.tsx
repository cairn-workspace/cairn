import { cn } from 'cn';
import type { ComponentType, ReactNode, SVGProps } from 'react';
import { Button } from './ui/button.js';
import { DIALOG_BUTTON } from './ui/dialog-shell.js';
import { Empty, EmptyContent, EmptyHeader, EmptyMedia } from './ui/empty.js';

type EmptyStateIcon = ComponentType<SVGProps<SVGSVGElement>>;

export interface EmptyStateProps {
  icon: EmptyStateIcon;
  media?: ReactNode;
  title: string;
  description?: string;
  action?: { label: string; onClick?: () => void; disabled?: boolean; testId?: string };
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
  hint,
  className,
  testId,
}: EmptyStateProps) {
  const HintIcon = hint?.icon;
  return (
    <Empty data-testid={testId} className={className}>
      <EmptyHeader className="gap-1">
        <EmptyMedia className="mb-3 text-icon">{media ?? <Icon className="size-8" />}</EmptyMedia>
        <h2 className="m-0 font-heading text-title font-title text-balance text-foreground">
          {title}
        </h2>
        {description != null && (
          <p className="m-0 max-w-80 text-ui text-balance text-content-secondary">{description}</p>
        )}
      </EmptyHeader>
      {(action != null || hint != null) && (
        <EmptyContent className="gap-2">
          {action != null && (
            <Button
              variant="primary"
              className={cn(DIALOG_BUTTON, 'pointer-coarse:h-11')}
              data-testid={action.testId}
              disabled={action.disabled}
              onClick={action.onClick}
            >
              {action.label}
            </Button>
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
