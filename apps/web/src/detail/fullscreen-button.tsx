import { Maximize2 } from 'lucide-react';
import { IconTooltip } from '../components/icon-tooltip.js';
import { Button } from '../components/ui/button.js';
import { useI18n } from '../i18n/provider.js';

export function FullscreenButton({
  testId,
  label,
  onClick,
}: {
  testId: string;
  label?: string;
  onClick: () => void;
}) {
  const { t } = useI18n();
  return (
    <IconTooltip
      label={label ?? t('全屏')}
      side="bottom"
      trigger={
        <Button
          variant="secondary"
          size="icon-sm"
          data-testid={testId}
          onClick={onClick}
          className="size-8 rounded-(--radius-control) border border-border/70 bg-card/95 text-content-secondary shadow-(--e1) hover:bg-card hover:text-foreground"
        />
      }
    >
      <Maximize2 aria-hidden className="size-3.5" />
    </IconTooltip>
  );
}
