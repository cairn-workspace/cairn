import { COMPUTER_HANDOFF_TIMEOUT_MS } from '@cairn/shared';
import { Monitor } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useComputers } from '../api/hooks.js';
import { clockTime } from '../api/mappers.js';
import { useLiveData } from '../api/provider.js';
import { useComputerControl } from '../api/use-computer-control.js';
import { useCanTakeOverBrowser, useOpenBrowserPane } from '../board/browser-pane.js';
import { takeoverComputer } from '../board/machine-screen-target.js';
import { useScreenControl } from '../board/screen-control.js';
import { NoticeLine } from '../components/chat/notice-line.js';
import { NoticeBanner } from '../components/notice-banner.js';
import { Button } from '../components/ui/button.js';
import { MessageScrollerItem } from '../components/ui/message-scroller.js';
import { toastError } from '../components/ui/toaster.js';
import type { ChiefStreamItem } from '../fixtures/records.js';
import { useIntervalNow } from '../hooks/use-interval-now.js';
import { useI18n } from '../i18n/provider.js';
import {
  currentDeviceSubscription,
  pushDeviceSupported,
  subscribeDevicePush,
} from '../pwa/push-device.js';

type TakeoverItem = Extract<ChiefStreamItem, { kind: 'takeover' }>;

const TICK_MS = 15_000;
const COMPUTERS_REFRESH_MS = 3_000;

function minutesLeft(startedAt: number | null, now: number): number | null {
  if (startedAt === null) return null;
  return Math.max(0, Math.ceil((startedAt + COMPUTER_HANDOFF_TIMEOUT_MS - now) / 60_000));
}

function useDevicePushOff(teamId: string | undefined, active: boolean) {
  const { t } = useI18n();
  const [off, setOff] = useState(false);
  useEffect(() => {
    if (!active || !pushDeviceSupported()) return;
    let cancelled = false;
    void currentDeviceSubscription()
      .then((subscription) => {
        if (!cancelled) setOff(subscription === null);
      })
      .catch((error) => {
        console.debug('cairn: recoverable operation failed', error);
      });
    return () => {
      cancelled = true;
    };
  }, [active]);
  const turnOn = () => {
    if (teamId === undefined) return;
    void subscribeDevicePush(teamId)
      .then(() => setOff(false))
      .catch((error) => toastError(t('开启通知失败，请重试。'), error));
  };
  return { off, turnOn };
}

export function TakeoverCard({ item }: { item: TakeoverItem }) {
  const { t } = useI18n();
  if (item.outcome !== 'waiting') {
    const title =
      item.outcome === 'handed-back'
        ? item.endedAt !== null
          ? t('你已交还 · {time}', { time: clockTime(item.endedAt) })
          : t('你已交还')
        : t('没有完成');
    const meta =
      item.outcome === 'handed-back' ? t('Coordinator 已继续') : t('这一步已停止，不会自动重试');
    return (
      <MessageScrollerItem style={{ contentVisibility: 'visible' }} className="mt-5">
        <NoticeLine
          layout="separator"
          icon={null}
          testId="chief-takeover"
          data-outcome={item.outcome}
          data-held="false"
          label={meta !== '' ? `${title} · ${meta}` : title}
        />
      </MessageScrollerItem>
    );
  }
  return <ActiveTakeoverCard item={item} />;
}

function ActiveTakeoverCard({ item }: { item: TakeoverItem }) {
  const { t } = useI18n();
  const { live, teamId } = useLiveData();
  const computersQ = useComputers(teamId, live, COMPUTERS_REFRESH_MS);
  const computer = takeoverComputer(computersQ.data ?? []);
  const browser = computer?.kind === 'browser';
  const openBrowserPane = useOpenBrowserPane();
  const canTakeOverBrowser = useCanTakeOverBrowser();
  const control = useComputerControl({ teamId, computer: browser ? null : computer });
  const screen = useScreenControl(control);
  const now = useIntervalNow(true, TICK_MS, false);
  const push = useDevicePushOff(teamId, true);
  const left = minutesLeft(item.startedAt, now);
  const online = computer?.machine.online === true && computer.state !== 'failed';
  const held = browser ? computer?.controlHolder === 'user' : control.controlHeld;

  const title = held ? (browser ? t('你正在操作浏览器') : t('你正在操作电脑')) : t('需要你登录');

  const meta = held
    ? browser
      ? t('Coordinator 已暂停，不读取页面')
      : t('Coordinator 已暂停，不读取屏幕')
    : item.reason;
  const blocked = browser && online && !canTakeOverBrowser;
  const timeLeft = left !== null ? t('还剩 {n} 分钟', { n: left }) : null;
  const statusFooter = !online ? (
    <span>{computer === null ? t('尚未连接电脑') : t('电脑离线')}</span>
  ) : blocked ? (
    <span>{t('在桌面端或更宽的窗口里接管')}</span>
  ) : control.failed ? (
    <span className="text-destructive" data-testid="chief-takeover-failed">
      {t('未能接管，电脑没有响应')}
    </span>
  ) : (
    <span />
  );

  return (
    <MessageScrollerItem style={{ contentVisibility: 'visible' }} className="mt-5">
      <NoticeBanner
        tone="waiting"
        icon={Monitor}
        role="region"
        data-testid="chief-takeover"
        data-outcome={item.outcome}
        data-held={held ? 'true' : 'false'}
        aria-label={t('需要你登录')}
        className="w-reply-bubble max-w-full"
        title={title}
        body={meta !== '' ? meta : undefined}
        footer={statusFooter}
        actions={
          <Button
            type="button"
            variant="primary"
            size="sm"
            className="pointer-coarse:h-11 pointer-coarse:px-4"
            disabled={!online || blocked}
            data-testid="chief-takeover-open"
            onClick={() => {
              if (browser) {
                openBrowserPane(true);
                return;
              }
              screen.want(true);
            }}
          >
            {t('接管')}
          </Button>
        }
      >
        {timeLeft !== null && (
          <p
            className="m-0 mt-1 text-ui text-content-secondary"
            data-testid="chief-takeover-time-left"
          >
            {timeLeft}
          </p>
        )}
        {push.off && (
          <p className="m-0 mt-1 text-ui text-content-secondary">
            {t('这台设备未开启推送，可能无法收到下次提醒。')}{' '}
            <Button
              type="button"
              variant="link"
              size="sm"
              className="relative h-auto p-0 text-ui"
              data-testid="chief-takeover-push-on"
              onClick={push.turnOn}
            >
              {t('开启推送')}
            </Button>
          </p>
        )}
      </NoticeBanner>
    </MessageScrollerItem>
  );
}
