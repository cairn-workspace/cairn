import type { AccountVendor } from '@cairn/shared';
import { Copy, ExternalLink } from 'lucide-react';
import { useState } from 'react';
import { useI18n } from '../../i18n/provider.js';
import { copyTextWithFeedback } from '../../lib/clipboard.js';
import { openExternalUrl, safeExternalHref } from '../../lib/open-external.js';
import { Button } from '../ui/button.js';
import { toastError } from '../ui/toaster.js';

export function UrlBox({ url, vendor }: { url: string; vendor: AccountVendor }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  if (safeExternalHref(url, vendor) === undefined) return null;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2 rounded-(--radius-control) bg-muted py-1.5 pr-1.5 pl-3">
      <code
        data-testid="account-login-url"
        title={url}
        translate="no"
        className="min-w-0 flex-1 basis-40 truncate font-mono text-ui text-foreground"
      >
        {url}
      </code>
      <span className="ml-auto flex flex-none items-center gap-1.5">
        <Button
          variant="secondary"
          size="sm"
          data-testid="account-login-copy-url"
          className="pointer-coarse:h-11"
          onClick={() =>
            copyTextWithFeedback(
              url,
              () => setCopied(true),
              (error) => toastError(t('复制失败，请重试。'), error),
            )
          }
        >
          <Copy aria-hidden data-icon="inline-start" />
          {copied ? t('已复制') : t('复制链接')}
        </Button>
        <Button
          variant="secondary"
          size="sm"
          data-testid="account-login-open"
          className="pointer-coarse:h-11"
          onClick={() => openExternalUrl(url, vendor)}
        >
          <ExternalLink aria-hidden data-icon="inline-start" />
          {t('打开')}
        </Button>
      </span>
    </div>
  );
}
