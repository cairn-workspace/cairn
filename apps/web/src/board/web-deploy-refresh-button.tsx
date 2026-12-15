import { cn } from 'cn';
import { RefreshCw } from 'lucide-react';
import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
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
  const [refreshing, setRefreshing] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  if (entry === null) return null;
  const idleLabel = `${t('页面已有新版本')} · ${t('刷新页面')}`;
  const label = refreshing ? t('正在刷新…') : idleLabel;

  const triggerRefresh = () => {
    if (refreshing) return;
    setRefreshing(true);
    const reduced =
      typeof window !== 'undefined' &&
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (reduced || typeof requestAnimationFrame !== 'function') {
      newDeployPrompt.refresh();
      return;
    }
    requestAnimationFrame(() => {
      timerRef.current = window.setTimeout(() => {
        timerRef.current = null;
        newDeployPrompt.refresh();
      }, 120);
    });
  };

  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <Button
            variant="ghost"
            size="icon-sm"
            data-testid="new-deploy-refresh"
            data-status={refreshing ? 'refreshing' : 'ready'}
            aria-label={label}
            aria-busy={refreshing || undefined}
            aria-disabled={refreshing || undefined}
            className={cn(idleClassName, 'relative', refreshing && 'cursor-default')}
            onClick={triggerRefresh}
          >
            <RefreshCw
              data-slot="new-deploy-icon"
              className={cn(iconClassName, refreshing && 'animate-spin motion-reduce:animate-none')}
              strokeWidth={1.75}
              aria-hidden
            />
            {!refreshing && (
              <span
                data-slot="new-deploy-mark"
                aria-hidden
                className="absolute top-0.5 right-0.5 size-1.5 rounded-full bg-primary"
              />
            )}
          </Button>
        }
      />
      <TooltipContent side="top" sideOffset={6}>
        <span>{label}</span>
        {!refreshing && <ShortcutHint keys={['mod', 'R']} />}
      </TooltipContent>
    </Tooltip>
  );
}
