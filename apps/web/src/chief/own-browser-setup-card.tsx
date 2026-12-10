import { OWN_BROWSER_EXTENSION_URL } from '@cairn/shared';
import { MessageBubble } from '../components/chat/message-bubble.js';
import { Button } from '../components/ui/button.js';
import { MessageScrollerItem } from '../components/ui/message-scroller.js';
import type { ChiefStreamItem } from '../fixtures/records.js';
import { useI18n } from '../i18n/provider.js';

type OwnBrowserSetupItem = Extract<ChiefStreamItem, { kind: 'own-browser-setup' }>;

export function OwnBrowserSetupCard({ item }: { item: OwnBrowserSetupItem }) {
  const { t } = useI18n();
  const { setup } = item;
  const title =
    setup.state === 'not-connected'
      ? t('连接你的 Chrome')
      : setup.state === 'pairing'
        ? t('在 Browser MCP 扩展里点 Allow')
        : t('Browser MCP 已暂停');
  const meta =
    setup.state === 'not-connected'
      ? t('在 Chrome 里安装 Browser MCP 扩展，安装后回复继续')
      : setup.state === 'pairing'
        ? setup.code !== null
          ? t('先核对扩展弹窗里的代码，点 Allow 后回复继续')
          : t('点 Allow 后回复继续')
        : t('在扩展弹窗里点 Resume，然后回复继续');
  return (
    <MessageScrollerItem style={{ contentVisibility: 'visible' }} className="mt-5">
      <MessageBubble
        side="coordinator"
        role="region"
        data-testid="chief-own-browser-setup"
        data-state={setup.state}
        aria-label={title}
        className="flex max-w-[min(100%,var(--container-reply-bubble))] flex-col gap-1 py-3"
      >
        <p className="m-0 flex items-center gap-2 text-ui font-title text-foreground">
          <span
            aria-hidden="true"
            data-slot="needs-you-dot"
            className="size-1.5 flex-none rounded-full bg-(--card-button)"
          />
          {title}
        </p>
        <p className="m-0 text-ui text-content-secondary">{meta}</p>
        {setup.state === 'pairing' && setup.code !== null && (
          <p
            className="m-0 mt-1 font-mono text-body text-foreground tabular-nums"
            data-testid="chief-own-browser-setup-code"
          >
            {setup.code}
          </p>
        )}
        {setup.state === 'not-connected' && (
          <div className="mt-2 flex flex-wrap items-center gap-3">
            <Button
              size="sm"
              className="pointer-coarse:h-11 pointer-coarse:px-4"
              data-testid="chief-own-browser-setup-install"
              nativeButton={false}
              render={<a href={OWN_BROWSER_EXTENSION_URL} target="_blank" rel="noreferrer" />}
            >
              {t('安装扩展')}
            </Button>
          </div>
        )}
      </MessageBubble>
    </MessageScrollerItem>
  );
}
