import { cn } from 'cn';
import { Check, Lock, X } from 'lucide-react';
import { CODE_PILL_CLS } from '../../../src/components/code-pill.js';
import { Button } from '../../../src/components/ui/button.js';

export type PermissionChoice = 'deny' | 'once' | 'always';

export interface PermissionCardProps {
  title: string;
  command: string;
  help?: string;
  alwaysLabel: string;
  resolution?: PermissionChoice | null;
  resolvedBy?: string;
  resolvedAt?: string;
  onChoose?: (choice: PermissionChoice) => void;
  className?: string;
}

const RESOLVED_LABEL: Record<PermissionChoice, string> = {
  deny: 'Denied',
  once: 'Allowed once',
  always: 'Always allowed',
};

export function PermissionCard({
  title,
  command,
  help,
  alwaysLabel,
  resolution = null,
  resolvedBy,
  resolvedAt,
  onChoose,
  className,
}: PermissionCardProps) {
  if (resolution != null) {
    const Icon = resolution === 'deny' ? X : Check;
    const [firstLine] = command.split('\n');
    return (
      <div
        data-slot="permission-card"
        data-resolution={resolution}
        className={cn(
          'flex items-center gap-2 rounded-(--radius-card) border border-border bg-card px-4 py-3.5 text-ui font-medium text-foreground',
          className,
        )}
      >
        <Icon className="size-5 flex-none text-content-secondary" />
        <span className="min-w-0 truncate">
          {RESOLVED_LABEL[resolution]}: <code className={CODE_PILL_CLS}>{firstLine}</code>
        </span>
        {resolvedBy != null && (
          <span className="ml-auto flex-none text-ui font-normal text-content-secondary">
            by {resolvedBy}
            {resolvedAt != null && ` · ${resolvedAt}`}
          </span>
        )}
      </div>
    );
  }
  return (
    <div
      data-slot="permission-card"
      data-resolution="pending"
      className={cn('rounded-(--radius-card) bg-card px-4 py-3.5 shadow-(--e1)', className)}
    >
      <div className="flex items-center gap-2 text-ui font-semibold text-foreground">
        <Lock className="size-5 flex-none text-(--waiting-ink)" />
        {title}
      </div>
      <pre className="mt-2.5 mb-0 overflow-auto rounded-(--radius-card) bg-canvas px-3 py-2.5 font-mono text-ui whitespace-pre-wrap text-content-secondary">
        {command}
      </pre>
      {help != null && <p className="mt-2 mb-0 text-ui text-content-secondary">{help}</p>}
      <div className="mt-3 flex flex-wrap gap-2">
        <Button
          variant="primary"
          size="sm"
          onClick={() => onChoose?.('deny')}
          className="h-6.5 px-2.25 text-ui"
        >
          Deny
        </Button>
        <Button
          size="sm"
          variant="secondary"
          onClick={() => onChoose?.('once')}
          className="h-6.5 px-2.25 text-ui text-content-secondary"
        >
          Allow once
        </Button>
        <Button
          size="sm"
          variant="ghost"
          onClick={() => onChoose?.('always')}
          className="h-6.5 px-2.25 text-ui text-content-secondary"
        >
          {alwaysLabel}
        </Button>
      </div>
    </div>
  );
}
