import type { MachineEnrollPollResponse } from '@cairn/shared';
import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useSearchParams } from 'react-router';
import { ApiError, api } from '../api/client.js';
import { useLiveData } from '../api/provider.js';
import { withCodeSpans } from '../components/notice-banner.js';
import { Button } from '../components/ui/button.js';
import { Card } from '../components/ui/card.js';
import { DIALOG_TITLE_CLS } from '../components/ui/dialog-shell.js';
import { DEMO_MODE } from '../demo/demo-gate.js';
import { useI18n } from '../i18n/provider.js';
import {
  ApproveByCode,
  CopyCommand,
  installCommand,
  resolveRunnerServerUrl,
  startCommand,
  useRunnerServerAccess,
} from '../resources/create-machine-dialog.js';
import { MACHINES_HREF } from '../resources/hrefs.js';

export type AuthorizePhase =
  | 'idle'
  | 'pending'
  | 'authorizing'
  | 'authorized'
  | 'rejected'
  | 'expired';

export function phaseFromPoll(res: MachineEnrollPollResponse): {
  phase: AuthorizePhase;
  polled?: boolean;
  name?: string;
  code?: string;
} {
  switch (res.status) {
    case 'pending':
      return {
        phase: 'pending',
        polled: true,
        ...(res.name ? { name: res.name } : {}),
        ...(res.code ? { code: res.code } : {}),
      };
    case 'authorized':
      return {
        phase: 'authorized',
        ...(res.name ? { name: res.name } : {}),
      };
    case 'rejected':
      return { phase: 'rejected' };
    case 'expired':
      return { phase: 'expired' };
  }
}

export async function resolveConfirmConflict(
  enrollId: string,
  err: unknown,
  poll: (enrollId: string) => Promise<MachineEnrollPollResponse>,
): Promise<{ phase: AuthorizePhase; name?: string }> {
  const fallbackPhase: AuthorizePhase =
    err instanceof Error && /rejected/i.test(err.message) ? 'rejected' : 'authorized';
  try {
    const latest = await poll(enrollId);
    const next = phaseFromPoll(latest);
    if (next.phase !== 'pending') {
      return { phase: next.phase, ...(next.name !== undefined ? { name: next.name } : {}) };
    }
    return { phase: fallbackPhase };
  } catch {
    return { phase: fallbackPhase };
  }
}

const POLL_INTERVAL_MS = 2_000;

const DESC_CLASS = 'm-0 text-ui text-content-secondary';

export function MachineAuthorizePage() {
  const { t } = useI18n();
  const { teamId } = useLiveData();
  const { search } = useLocation();
  const [searchParams] = useSearchParams();
  const enrollId = searchParams.get('enroll');
  const [phase, setPhase] = useState<AuthorizePhase>(enrollId !== null ? 'pending' : 'idle');
  const [failed, setFailed] = useState<string | null>(null);
  const [name, setName] = useState<string | null>(null);
  const [code, setCode] = useState<string | null>(null);
  const [polled, setPolled] = useState(false);
  const [pollFailed, setPollFailed] = useState(false);
  const { access, failed: accessFailed, hostAddress } = useRunnerServerAccess(phase === 'idle');
  const stopped = useRef(false);
  useEffect(() => {
    stopped.current = false;
    return () => {
      stopped.current = true;
    };
  }, []);

  useEffect(() => {
    if (enrollId === null || phase !== 'pending' || DEMO_MODE) return;
    const tick = async () => {
      try {
        const res = await api.post<MachineEnrollPollResponse>('/api/machine/enroll/poll', {
          enrollId,
        });
        if (stopped.current) return;
        setPollFailed(false);
        const next = phaseFromPoll(res);
        if (next.polled) setPolled(true);
        if (next.name) setName(next.name);
        if (next.code) setCode(next.code);
        if (next.phase !== 'pending') setPhase(next.phase);
      } catch {
        if (!stopped.current) setPollFailed(true);
      }
    };
    void tick();
    const timer = setInterval(() => void tick(), POLL_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [enrollId, phase]);

  const confirm = async (): Promise<void> => {
    if (enrollId === null || phase !== 'pending') return;
    setPhase('authorizing');
    setFailed(null);
    try {
      await api.post('/api/machine/enroll/confirm', { enrollId });
      setPhase('authorized');
    } catch (err) {
      const status = err instanceof ApiError ? err.status : null;
      if (status === 409) {
        const resolved = await resolveConfirmConflict(enrollId, err, (id) =>
          api.post<MachineEnrollPollResponse>('/api/machine/enroll/poll', { enrollId: id }),
        );
        if (stopped.current) return;
        if (resolved.name) setName(resolved.name);
        setPhase(resolved.phase);
      } else if (status === 404) setPhase('expired');
      else {
        setPhase('pending');
        setFailed(err instanceof Error ? err.message : String(err));
      }
    }
  };

  const { serverUrl, usingFallbackOrigin } = resolveRunnerServerUrl(
    access,
    accessFailed,
    hostAddress,
  );
  const backSearch = new URLSearchParams(search);
  backSearch.delete('enroll');
  const waiting = phase === 'pending' || phase === 'authorizing';

  return (
    <div className="authorize-backdrop desktop-titlebar-drag fixed inset-0 flex items-center justify-center overflow-y-auto bg-background px-6 pt-[calc(1.5rem+var(--titlebar-safe-top))] pb-6">
      <div className="flex w-(--dialog-w-m) max-w-full flex-col items-center gap-4">
        <Card role="region" aria-label={t('授权执行机')} className="w-full gap-3 p-6">
          <h1 className={DIALOG_TITLE_CLS}>{t('授权执行机')}</h1>
          {phase === 'idle' &&
            (serverUrl === null ? (
              <p className={DESC_CLASS}>{t('正在检查服务器地址…')}</p>
            ) : (
              <>
                <p className={DESC_CLASS}>
                  {t(
                    '在要接入的电脑上依次运行这两条命令。终端会给出授权链接，打开它就能确认，或直接把终端显示的批准码填在下方。',
                  )}
                </p>
                <CopyCommand command={installCommand(serverUrl)} />
                <CopyCommand command={startCommand(serverUrl)} />
                <ApproveByCode teamId={teamId} />
                {usingFallbackOrigin && serverUrl === window.location.origin && (
                  <p className="m-0 text-ui text-content-secondary">
                    {t('正使用当前页面地址注册；如需跨网络访问，可在设置中配置 Tailscale。')}
                  </p>
                )}
              </>
            ))}
          {waiting && (
            <>
              <p className={DESC_CLASS}>{t('有一台执行机请求接入当前 Cairn 主机。')}</p>
              {code !== null && (
                <div className="flex items-baseline justify-between gap-3 rounded-(--radius-control) border border-border px-3 py-2 text-ui">
                  <span className="text-content-secondary">{t('确认码')}</span>
                  <span className="font-mono text-foreground tabular-nums select-text">{code}</span>
                </div>
              )}
              {name !== null && (
                <>
                  <div className="flex items-baseline justify-between gap-3 rounded-(--radius-control) border border-border px-3 py-2 text-ui">
                    <span className="text-content-secondary">{t('执行机名称')}</span>
                    <span className="font-mono text-foreground break-all select-text">{name}</span>
                  </div>
                  <p className="m-0 text-ui text-content-secondary">
                    {t('名字是那台电脑自己报的。和终端里显示的一样才确认。')}
                  </p>
                </>
              )}
              <Button
                variant="primary"
                className="w-full pointer-coarse:h-11"
                disabled={!polled || phase === 'authorizing'}
                onClick={() => void confirm()}
              >
                {phase === 'authorizing'
                  ? t('正在授权…')
                  : polled
                    ? t('确认授权')
                    : t('正在连接执行机…')}
              </Button>
              {pollFailed && !polled && (
                <p className="m-0 text-ui text-content-secondary" role="status">
                  {t('无法连接服务器，正在重试。请检查网络。')}
                </p>
              )}
              {failed !== null && (
                <p
                  className="m-0 text-ui text-destructive [&_code]:whitespace-nowrap"
                  role="alert"
                  title={failed}
                >
                  {withCodeSpans(
                    t('授权未成功，请重试。仍然失败时，在执行机上重新运行 `cairn-runner start`。'),
                  )}
                </p>
              )}
            </>
          )}
          {phase === 'authorized' && (
            <p className={DESC_CLASS}>
              {name !== null
                ? t('授权完成，{name} 已注册为执行机。终端会自动连接，可以关闭这一页。', {
                    name,
                  })
                : t('授权完成，执行机已注册。终端会自动连接，可以关闭这一页。')}
            </p>
          )}
          {phase === 'rejected' && (
            <p className={`${DESC_CLASS} [&_code]:whitespace-nowrap`}>
              {withCodeSpans(
                t(
                  '授权请求已被拒绝。如需接入，请在执行机上重新运行 `cairn-runner start` 获取新链接。',
                ),
              )}
            </p>
          )}
          {phase === 'expired' && (
            <p className={`${DESC_CLASS} [&_code]:whitespace-nowrap`}>
              {withCodeSpans(
                t('授权链接已过期。在执行机上重新运行 `cairn-runner start` 获取新链接。'),
              )}
            </p>
          )}
        </Card>
        <Link
          className="inline-flex min-h-6 items-center text-ui pointer-coarse:min-h-11"
          to={{ pathname: MACHINES_HREF, search: backSearch.toString() }}
        >
          {t('← 返回执行机')}
        </Link>
      </div>
    </div>
  );
}
