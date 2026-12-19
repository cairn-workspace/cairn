import { Globe } from 'lucide-react';
import { useLocation } from 'react-router';
import { useAgentBrowser, useOpenBrowserPane } from '../board/browser-pane.js';
import { NOTICE_ACTION_CLS, NoticeLine } from '../components/chat/notice-line.js';
import { Button } from '../components/ui/button.js';
import { MessageScrollerItem } from '../components/ui/message-scroller.js';
import { useI18n } from '../i18n/provider.js';
import { truncateMiddle } from '../lib/truncate-middle.js';

function hostOf(url: string): string {
  return URL.canParse(url) ? new URL(url).host || url : url;
}

let machinesPanelPreloaded = false;

function preloadComputersTab(): void {
  if (machinesPanelPreloaded) return;
  machinesPanelPreloaded = true;
  void import('../board/machines-panel.js').catch(() => {
    machinesPanelPreloaded = false;
  });
}

export function BrowserEntryRow({ url }: { url: string }) {
  const { t } = useI18n();
  const { search } = useLocation();
  const browser = useAgentBrowser();
  const openPane = useOpenBrowserPane();
  if (browser === null) return <div aria-hidden="true" className="h-px" />;
  const open = new URLSearchParams(search).get('pane') === 'browser';
  return (
    <MessageScrollerItem style={{ contentVisibility: 'visible' }} className="mt-5">
      <NoticeLine
        layout="separator"
        icon={Globe}
        testId="chief-browser-entry"
        title={url}
        label={t('浏览器 · {host}', { host: truncateMiddle(hostOf(url), 40) })}
        actions={
          open ? undefined : (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className={NOTICE_ACTION_CLS}
              data-testid="chief-browser-entry-open"
              onPointerEnter={preloadComputersTab}
              onFocus={preloadComputersTab}
              onClick={() => openPane(false)}
            >
              {t('查看')}
            </Button>
          )
        }
      />
    </MessageScrollerItem>
  );
}
