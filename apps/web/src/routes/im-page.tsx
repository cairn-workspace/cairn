import type {
  ImConnectionRecord,
  ImConnectionStatus,
  ImPlatform,
  ImWechatLoginStart,
} from '@cairn/shared';
import { resolveScenario } from '@fixtures/scenario.js';
import { Ellipsis, Hash, MessageCircle } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useSearchParams } from 'react-router';
import {
  useImConnections,
  useImMutations,
  useImPairingRequests,
  useImWechatLoginPoll,
} from '../api/hooks.js';
import { useLiveData } from '../api/provider.js';
import { FormActions, FormField, FormStack } from '../components/form-layout.js';
import { IconTooltip } from '../components/icon-tooltip.js';
import { KeyedMenuContent, KeyedMenuItem } from '../components/menu-keys.js';
import { QrCode } from '../components/qr-code.js';
import { mergeQueries, QueryBoundary } from '../components/query-state.js';
import { SettingsCard } from '../components/settings-list.js';
import { SignInView } from '../components/sign-in-view.js';
import { Button } from '../components/ui/button.js';
import { DIALOG_BUTTON, DialogShell } from '../components/ui/dialog-shell.js';
import { DropdownMenu, DropdownMenuTrigger } from '../components/ui/dropdown-menu.js';
import { Input } from '../components/ui/input.js';
import { toastError } from '../components/ui/toaster.js';
import { imPlatformLabel } from '../coordinator/im-channel.js';
import { blockDemoWrite } from '../demo/demo-gate.js';
import { useI18n } from '../i18n/provider.js';
import { SLACK_APP_CREATE_URL } from '../lib/slack-app-manifest.js';
import { DeleteConfirm } from '../overlay/delete-confirm.js';
import { PageShell, useEmbeddedShellActive } from '../pages/shell.js';
import { IntegrationRow, ResourceRow, RowDesc, RowText, RowTitle } from '../resources/parts.js';
import { imSendErrorText } from './im-send-error.js';

export const IM_ROUTE = 'im-connections';

const STATUS_LABEL: Record<ImConnectionStatus, string> = {
  connecting: '连接中',
  ready: '已连接',
  degraded: '不稳定',
  expired: '凭证失效',
  error: '错误',
};

const PLATFORM_ORDER: readonly ImPlatform[] = ['slack', 'wechat'];

const PLATFORM_COPY: Record<ImPlatform, { name: string; description: string; connect: string }> = {
  slack: {
    name: 'Slack',
    description: '用应用凭据连接，在私聊里和 Coordinator 对话',
    connect: '连接 Slack',
  },
  wechat: {
    name: '微信',
    description: '扫码登录，在聊天里回复数字或文字就能点卡片上的按钮',
    connect: '连接微信',
  },
};

const SLACK_APP_TOKEN_RE = /^xapp-[A-Za-z0-9-]+$/;
const SLACK_BOT_TOKEN_RE = /^xoxb-[A-Za-z0-9-]+$/;

function SlackConnectDialog({
  onClose,
  onSubmit,
  pending,
}: {
  onClose: () => void;
  onSubmit: (appToken: string, botToken: string) => void;
  pending: boolean;
}) {
  const { t } = useI18n();
  const [appToken, setAppToken] = useState('');
  const [botToken, setBotToken] = useState('');
  const appTokenRef = useRef<HTMLInputElement>(null);
  const trimmedApp = appToken.trim();
  const trimmedBot = botToken.trim();
  const badApp = trimmedApp !== '' && !SLACK_APP_TOKEN_RE.test(trimmedApp);
  const badBot = trimmedBot !== '' && !SLACK_BOT_TOKEN_RE.test(trimmedBot);
  const ready = trimmedApp !== '' && trimmedBot !== '' && !badApp && !badBot;
  const submit = () => {
    if (pending || !ready) return;
    onSubmit(trimmedApp, trimmedBot);
  };
  return (
    <DialogShell
      title={t('连接 Slack')}
      busy={pending}
      subtitle={
        <>
          <span className="block">{t('新建一个 Slack App，把两个 token 粘贴到这里。')}</span>
          <a
            className="flex min-h-6 w-fit items-center text-foreground pointer-coarse:min-h-11"
            href={SLACK_APP_CREATE_URL}
            target="_blank"
            rel="noopener noreferrer"
          >
            {t('用 Cairn 的设置创建 Slack App')}
          </a>
        </>
      }
      onClose={onClose}
      initialFocus={appTokenRef}
      footer={
        <FormActions
          className="pt-0"
          primary={{
            label: pending ? t('提交中…') : t('连接 Slack'),
            onClick: submit,
            disabled: pending || !ready,
            testId: 'im-connect-submit',
          }}
          secondary={{ label: t('取消'), onClick: onClose, disabled: pending }}
        />
      }
    >
      <form
        onSubmit={(event) => {
          event.preventDefault();
          submit();
        }}
      >
        <FormStack>
          <FormField
            label="App-Level Token"
            htmlFor="im-app-token"
            help={
              badApp ? (
                <span role="alert" data-testid="im-app-token-error" className="text-destructive">
                  {t('App-Level Token 需以 {prefix} 开头。', { prefix: 'xapp-' })}
                </span>
              ) : (
                t('Basic Information → App-Level Tokens 里生成，scope 选 connections:write。')
              )
            }
          >
            <Input
              ref={appTokenRef}
              id="im-app-token"
              type="password"
              spellCheck={false}
              value={appToken}
              aria-invalid={badApp}
              onChange={(event) => setAppToken(event.target.value)}
              placeholder="xapp-…"
              autoComplete="off"
              data-testid="im-app-token-input"
            />
          </FormField>
          <FormField
            label="Bot Token"
            htmlFor="im-bot-token"
            help={
              badBot ? (
                <span role="alert" data-testid="im-bot-token-error" className="text-destructive">
                  {t('Bot Token 需以 {prefix} 开头。', { prefix: 'xoxb-' })}
                </span>
              ) : (
                t(
                  '先把 Slack App 安装到工作区，再复制 OAuth & Permissions 里的 Bot User OAuth Token。',
                )
              )
            }
          >
            <Input
              id="im-bot-token"
              type="password"
              spellCheck={false}
              value={botToken}
              aria-invalid={badBot}
              onChange={(event) => setBotToken(event.target.value)}
              placeholder="xoxb-…"
              autoComplete="off"
              data-testid="im-bot-token-input"
            />
          </FormField>
        </FormStack>
      </form>
    </DialogShell>
  );
}

function WechatLoginDialog({
  teamId,
  login,
  restarting,
  onClose,
  onDone,
  onRetry,
}: {
  teamId: string | undefined;
  login: ImWechatLoginStart;
  restarting: boolean;
  onClose: () => void;
  onDone: () => void;
  onRetry: () => void;
}) {
  const { t } = useI18n();
  const [expired, setExpired] = useState(false);
  const failed = expired || login.qr === undefined;
  const poll = useImWechatLoginPoll(teamId, login.loginId, !failed);
  const failedText =
    login.qr === undefined ? t('二维码获取失败，请重新扫码。') : t('二维码已过期，请重新扫码。');
  useEffect(() => {
    const data = poll.data;
    if (data === undefined) return;
    if (data.status === 'done') onDone();
    else if (data.status === 'expired') setExpired(true);
  }, [poll.data, onDone]);
  return (
    <DialogShell
      title={t('连接微信')}
      busy={restarting}
      subtitle={failed ? failedText : t('用微信扫描二维码，5 分钟内有效。')}
      onClose={onClose}
      footer={
        failed ? (
          <Button
            variant="primary"
            className={DIALOG_BUTTON}
            disabled={restarting}
            onClick={onRetry}
            data-testid="im-wechat-retry"
          >
            {t('重新扫码')}
          </Button>
        ) : undefined
      }
    >
      {failed ? (
        <SignInView testId="im-wechat-expired" failure={failedText} />
      ) : (
        <SignInView
          media={<QrCode text={login.qr ?? ''} label={t('微信登录二维码')} />}
          waiting={t('等待微信确认…')}
        />
      )}
    </DialogShell>
  );
}

const platformIcon = (platform: ImPlatform) =>
  platform === 'wechat' ? (
    <MessageCircle className="size-5 text-content-secondary" aria-hidden="true" />
  ) : (
    <Hash className="size-5 text-content-secondary" aria-hidden="true" />
  );

export function ImConnectionsPage() {
  const { t } = useI18n();
  const [searchParams] = useSearchParams();
  const fixture = resolveScenario(searchParams);
  const { live, teamId } = useLiveData();
  const active = useEmbeddedShellActive();
  const connectionsQ = useImConnections(teamId, live, active);
  const requestsQ = useImPairingRequests(teamId, live, active);
  const mutations = useImMutations(teamId);
  const [connectingSlack, setConnectingSlack] = useState(false);
  const [wechatLogin, setWechatLogin] = useState<ImWechatLoginStart | null>(null);
  const [deleting, setDeleting] = useState<ImConnectionRecord | null>(null);
  const connections = connectionsQ.data?.connections ?? [];
  const requests = (requestsQ.data?.requests ?? []).filter((row) => row.status === 'pending');
  const connectionIds = new Set(connections.map((conn) => conn.id));
  const startWechatLogin = () =>
    mutations.startWechatLogin.mutate(undefined, {
      onSuccess: setWechatLogin,
      onError: (error) => toastError(t('微信登录失败，请重试。'), error),
    });
  const connect = (platform: ImPlatform) =>
    platform === 'slack' ? setConnectingSlack(true) : startWechatLogin();
  const connectionName = (conn: ImConnectionRecord) =>
    conn.accountLabel ?? (conn.platform === 'wechat' ? t('微信账号') : 'Slack');
  const remove = () => {
    if (deleting === null || mutations.deleteConnection.isPending) return;
    mutations.deleteConnection.mutate(deleting.id, {
      onSuccess: () => setDeleting(null),
      onError: (error) => toastError(t('删除失败，请重试。'), error),
    });
  };

  const pairingRow = (request: (typeof requests)[number]) => (
    <ResourceRow key={request.id} className="pl-12" data-testid={`im-pairing-${request.id}`}>
      <RowText>
        <RowTitle>{request.senderName ?? request.senderId}</RowTitle>
        <RowDesc>
          {t('请求配对 · {platform}', { platform: imPlatformLabel(request.platform, t) })}
        </RowDesc>
      </RowText>
      <span className="flex flex-none items-center gap-2">
        <Button
          variant="ghost"
          size="sm"
          disabled={mutations.decidePairing.isPending}
          onClick={() =>
            mutations.decidePairing.mutate(
              { id: request.id, decision: 'rejected' },
              { onError: (error) => toastError(t('拒绝失败，请重试。'), error) },
            )
          }
          data-testid={`im-reject-${request.id}`}
        >
          {t('拒绝')}
        </Button>
        <Button
          variant="secondary"
          size="sm"
          disabled={mutations.decidePairing.isPending}
          onClick={() =>
            mutations.decidePairing.mutate(
              { id: request.id, decision: 'approved' },
              { onError: (error) => toastError(t('批准失败，请重试。'), error) },
            )
          }
          data-testid={`im-approve-${request.id}`}
        >
          {t('批准')}
        </Button>
      </span>
    </ResourceRow>
  );

  const repairButton = (conn: ImConnectionRecord) =>
    conn.status === 'expired' && conn.platform === 'wechat' ? (
      <Button
        variant="secondary"
        size="sm"
        disabled={mutations.startWechatLogin.isPending}
        onClick={startWechatLogin}
        data-testid={`im-rescan-${conn.id}`}
      >
        {t('重新扫码')}
      </Button>
    ) : conn.status === 'degraded' ||
      conn.status === 'expired' ||
      conn.status === 'error' ||
      conn.lastSendErrorReason !== null ? (
      <Button
        variant="secondary"
        size="sm"
        disabled={mutations.reconnectConnection.isPending}
        onClick={() =>
          mutations.reconnectConnection.mutate(conn.id, {
            onError: (error) => toastError(t('重连失败，请重试。'), error),
          })
        }
        data-testid={`im-reconnect-${conn.id}`}
      >
        {t('重连')}
      </Button>
    ) : null;

  const connectionRow = (conn: ImConnectionRecord) => {
    const failing =
      conn.status === 'degraded' ||
      conn.status === 'expired' ||
      conn.status === 'error' ||
      conn.lastSendErrorReason !== null;
    const sendErrorText =
      conn.statusDetail === null
        ? imSendErrorText(conn, t, t(PLATFORM_COPY[conn.platform].name))
        : null;
    const name = connectionName(conn);
    return (
      <IntegrationRow
        key={conn.id}
        testId={`im-connection-${conn.id}`}
        icon={platformIcon(conn.platform)}
        name={name}
        {...(conn.accountLabel !== null ? { kind: t(PLATFORM_COPY[conn.platform].name) } : {})}
        description={
          <>
            <span className={failing ? 'text-destructive' : undefined}>
              {t(STATUS_LABEL[conn.status])}
            </span>
            {conn.pairedSenders.length > 0 &&
              ` · ${t('已配对 {count} 个联系人', { count: conn.pairedSenders.length })}`}
            {conn.statusDetail !== null && ` · ${conn.statusDetail}`}
            {sendErrorText !== null && (
              <>
                {' · '}
                <span className="text-destructive" title={conn.lastSendError ?? undefined}>
                  {sendErrorText}
                </span>
              </>
            )}
          </>
        }
        action={
          <>
            {repairButton(conn)}
            <DropdownMenu>
              <IconTooltip
                label={t('{name} 的菜单', { name })}
                trigger={
                  <DropdownMenuTrigger
                    render={
                      <Button
                        variant="ghost"
                        size="icon-sm"
                        data-testid={`im-menu-${conn.id}`}
                        className="text-content-secondary hover:bg-transparent hover:text-foreground aria-expanded:bg-menu-hover aria-expanded:text-foreground pointer-coarse:size-11 dark:hover:bg-transparent dark:aria-expanded:bg-menu-hover"
                      />
                    }
                  />
                }
              >
                <Ellipsis aria-hidden strokeWidth={1.75} />
              </IconTooltip>
              <KeyedMenuContent
                side="bottom"
                align="end"
                sideOffset={4}
                className="w-auto min-w-40"
              >
                {live && !(conn.status === 'expired' && conn.platform === 'wechat') && (
                  <KeyedMenuItem
                    shortcut="R"
                    disabled={mutations.reconnectConnection.isPending}
                    data-testid={`im-reconnect-menu-${conn.id}`}
                    onClick={() =>
                      mutations.reconnectConnection.mutate(conn.id, {
                        onError: (error) => toastError(t('重连失败，请重试。'), error),
                      })
                    }
                  >
                    {t('重连')}
                  </KeyedMenuItem>
                )}
                {live && (
                  <KeyedMenuItem
                    shortcut="C"
                    data-testid={`im-connect-another-${conn.id}`}
                    onClick={() => connect(conn.platform)}
                  >
                    {t('再连接一个')}
                  </KeyedMenuItem>
                )}
                <KeyedMenuItem
                  shortcut="D"
                  confirms
                  data-testid={`im-delete-${conn.id}`}
                  onClick={() => setDeleting(conn)}
                >
                  {t('删除')}
                </KeyedMenuItem>
              </KeyedMenuContent>
            </DropdownMenu>
          </>
        }
      />
    );
  };

  const platformRows = (platform: ImPlatform) => {
    const own = connections.filter((conn) => conn.platform === platform);
    const copy = PLATFORM_COPY[platform];
    const orphans = requests.filter(
      (request) => request.platform === platform && !connectionIds.has(request.connId),
    );
    if (own.length === 0)
      return [
        <IntegrationRow
          key={platform}
          testId={`im-platform-${platform}`}
          icon={platformIcon(platform)}
          name={t(copy.name)}
          description={t(copy.description)}
          action={
            <Button
              variant="secondary"
              size="sm"
              disabled={platform === 'wechat' && mutations.startWechatLogin.isPending}
              onClick={() => {
                if (!live) {
                  blockDemoWrite();
                  return;
                }
                connect(platform);
              }}
              data-testid={`im-connect-${platform}`}
            >
              {t(copy.connect)}
            </Button>
          }
        />,
        ...orphans.map(pairingRow),
      ];
    return [
      ...own.flatMap((conn) => [
        connectionRow(conn),
        ...requests.filter((request) => request.connId === conn.id).map(pairingRow),
      ]),
      ...orphans.map(pairingRow),
    ];
  };

  return (
    <PageShell
      route={IM_ROUTE}
      fixture={fixture}
      selected="none"
      title={t('聊天应用')}
      info={t('连接 Slack 或微信后，就能直接用手机和 Coordinator 对话。')}
    >
      <div data-testid="im-platforms" className="mt-6">
        <QueryBoundary
          query={live ? mergeQueries(connectionsQ, requestsQ) : undefined}
          isEmpty={live && connectionsQ.data === undefined}
          empty={null}
          loadingLabel={t('正在加载聊天应用')}
          errorTitle={t('聊天应用未能加载')}
        >
          <SettingsCard>{PLATFORM_ORDER.flatMap(platformRows)}</SettingsCard>
        </QueryBoundary>
      </div>
      {active && connectingSlack && (
        <SlackConnectDialog
          pending={mutations.connectSlack.isPending}
          onClose={() => setConnectingSlack(false)}
          onSubmit={(appToken, botToken) =>
            mutations.connectSlack.mutate(
              { appToken, botToken },
              {
                onSuccess: () => setConnectingSlack(false),
                onError: (error) => toastError(t('连接失败，请重试。'), error),
              },
            )
          }
        />
      )}
      {active && wechatLogin !== null && (
        <WechatLoginDialog
          key={wechatLogin.loginId}
          teamId={teamId}
          login={wechatLogin}
          restarting={mutations.startWechatLogin.isPending}
          onClose={() => setWechatLogin(null)}
          onDone={() => {
            void connectionsQ.refetch();
            setWechatLogin(null);
          }}
          onRetry={startWechatLogin}
        />
      )}
      <DeleteConfirm
        open={deleting !== null && active}
        busy={mutations.deleteConnection.isPending}
        title={t('删除连接？')}
        name={deleting === null ? '' : connectionName(deleting)}
        consequence={t('删除后，配对的联系人就不能再通过它找 Coordinator。')}
        ariaLabel={t('删除 {name}', { name: deleting === null ? '' : connectionName(deleting) })}
        onClose={() => {
          if (!mutations.deleteConnection.isPending) setDeleting(null);
        }}
        onConfirm={remove}
      />
    </PageShell>
  );
}
