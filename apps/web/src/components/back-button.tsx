import { ArrowLeft } from 'lucide-react';
import { Button } from './ui/button.js';

// The way back from a settings drill-down to the list it came from: a quiet ← <list> above the detail, at every width
// (应用 → 自定义 MCP, 技能 → a skill).
export function BackButton({
  label,
  onClick,
  testId,
}: {
  label: string;
  onClick: () => void;
  testId?: string;
}) {
  return (
    <Button
      variant="ghost"
      size="sm"
      onClick={onClick}
      data-testid={testId}
      className="gap-1.5 self-start text-content-secondary max-sm:h-11 pointer-coarse:h-11"
    >
      <ArrowLeft aria-hidden className="size-4" />
      {label}
    </Button>
  );
}
