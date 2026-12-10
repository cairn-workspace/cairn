import { useI18n } from '../../i18n/provider.js';
import { Button } from '../ui/button.js';

export interface UnsentActions {
  retry: (outboxKey: string) => void;
  withdraw?: ((outboxKey: string) => void) | undefined;
}

export function UnsentSendRetry({ onRetry }: { onRetry?: (() => void) | undefined }) {
  const { t } = useI18n();
  if (onRetry === undefined)
    return (
      <span data-testid="user-msg-retry" className="mt-1 text-ui text-destructive">
        {t('未发送')}
      </span>
    );
  return (
    <Button
      variant="ghost"
      size="sm"
      data-testid="user-msg-retry"
      onClick={onRetry}
      className="mt-1 h-6 px-1.5 text-ui text-destructive hover:text-destructive pointer-coarse:min-h-11"
    >
      {t('未发送 · 重试')}
    </Button>
  );
}
