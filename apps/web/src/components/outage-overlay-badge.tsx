import { useI18n } from '../i18n/provider.js';
import { Badge } from './ui/badge.js';
import { Button } from './ui/button.js';

export function OutageOverlayBadge({ retryNow }: { retryNow: () => void }) {
  const { t } = useI18n();
  return (
    <div role="status" className="fixed top-2 right-3 z-(--z-dialog) flex items-center gap-1.5">
      <Badge variant="secondary" className="bg-popover text-muted-foreground transition-none">
        {t('无法连接服务器')}
      </Badge>
      <Button
        variant="ghost"
        size="sm"
        className="h-5 px-2 text-caption text-muted-foreground"
        onClick={retryNow}
      >
        {t('立即重试')}
      </Button>
    </div>
  );
}
