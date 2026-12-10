import { cn } from 'cn';
import { RefreshCw } from 'lucide-react';
import { useSyncExternalStore } from 'react';
import { ShortcutHint } from '../components/shortcut-hint.js';
import { Button } from '../components/ui/button.js';
import { Tooltip, TooltipContent, TooltipTrigger } from '../components/ui/tooltip.js';
import { useI18n } from '../i18n/provider.js';
import { newDeployPrompt } from '../stale-build-reload.js';

export function WebDeployRefreshButton({
  iconClassName,
  idleClassName,
}: {
  iconClassName: string;
  idleClassName: string;
}) {
  const { t } = useI18n();
  const entry = useSyncExternalStore(
    newDeployPrompt.subscribe,
    newDeployPrompt.availableEntry,
    newDeployPrompt.availableEntry,
  );
  if (entry === null) return null;
  const label = `${t('页面已有新版本')} · ${t('刷新页面')}`;
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            data-testid="new-deploy-refresh"
            aria-label={label}
            className={cn(idleClassName, 'relative')}
            onClick={() => newDeployPrompt.refresh()}
          >
            <RefreshCw className={iconClassName} strokeWidth={1.75} aria-hidden />
            <span
              data-slot="new-deploy-mark"
              aria-hidden
              className="absolute top-0.5 right-0.5 size-1.5 rounded-full bg-primary"
            />
          </Button>
        }
      />
      <TooltipContent side="top" sideOffset={6}>
        <span>{label}</span>
        <ShortcutHint keys={['mod', 'R']} />
      </TooltipContent>
    </Tooltip>
  );
}
