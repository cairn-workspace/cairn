import {
  isDirectOAuthOrigin,
  MCP_CATALOG,
  type McpCatalogEntry,
  type McpConnectorRecord,
  mcpCatalogEntry,
  type StartMcpConnectorOAuthBody,
  startMcpConnectorOAuthBodySchema,
} from '@cairn/shared';

export { isDirectOAuthOrigin };

import { resolveScenario } from '@fixtures/scenario.js';
import { Ban } from 'lucide-react';
import { useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router';
import { ApiError } from '../api/client.js';
import {
  useApiMutations,
  useComposioApps,
  useGithubConnector,
  useLocalMcp,
  useMachines,
  useMcpConnectors,
} from '../api/hooks.js';
import { mapMachines } from '../api/mappers.js';
import { useLiveData } from '../api/provider.js';
import { NoticeBanner } from '../components/notice-banner.js';
import { QueryBoundary } from '../components/query-state.js';
import { SyncHealthBanner } from '../components/sync-health-banner.js';
import { Button } from '../components/ui/button.js';
import { toast, toastError, toastSuccess } from '../components/ui/toaster.js';
import { useI18n } from '../i18n/provider.js';
import { markErrorSurfaced } from '../lib/mutation-error-report.js';
import { openExternalUrl } from '../lib/open-external.js';
import { EmbeddedShell, useEmbeddedShellActive } from '../pages/embedded-shell.js';
import { PageShell } from '../pages/shell.js';
import type { GithubDeviceFixtureStep } from '../types/records.js';
import { ComposioKeyDialog, type ComposioTargetApp } from './connect-apps/composio-key-dialog.js';
import { useComposioSnapshot } from './connect-apps/composio-snapshot.js';
import { ConnectAppsView } from './connect-apps/connect-apps-view.js';
import { CustomMcpView } from './connect-apps/custom-mcp-view.js';
import { type DirectoryAppItem, mergeDirectoryApps } from './connect-apps/directory-merge.js';
import { MCP_HREF } from './hrefs.js';
import {
  McpConnectorDialog,
  type McpDialogTarget,
  type McpOAuthRequest,
  type McpSignIn,
  McpSignInDialog,
  runnerNamesOf,
} from './mcp-connector-dialog.js';
import { GithubDeviceDialog } from './mcp-github-device-dialog.js';

type FixtureDialog =
  | { kind: 'catalog'; catalogId: string }
  | { kind: 'custom' }
  | { kind: 'manage'; connectorId: string }
  | { kind: 'authorizing'; catalogId: string }
  | { kind: 'confirm'; name: string; host: string }
  | { kind: 'landing'; reason: string; name?: string }
  | { kind: 'github-device'; step: GithubDeviceFixtureStep };

interface DeviceTarget {
  connectorId?: string;
  bound?: McpConnectorRecord;
  run: number;
}

interface SignInAttempt {
  name: string;
  body: StartMcpConnectorOAuthBody;
  catalogId?: string;
}

interface SignInNotice {
  title: string;
  body: string;
  retry?: SignInAttempt;
}

type Layer = 'apps' | 'custom-mcp';

type Translate = (text: string, vars?: Record<string, string>) => string;

const ATTEMPT_KEY = 'cairn.mcpSignInAttempt';

function saveAttempt(attempt: SignInAttempt) {
  try {
    sessionStorage.setItem(ATTEMPT_KEY, JSON.stringify(attempt));
  } catch (error) {
    console.debug('cairn: recoverable operation failed', error);
  }
}

function readAttempt(): SignInAttempt | null {
  try {
    const raw: unknown = JSON.parse(sessionStorage.getItem(ATTEMPT_KEY) ?? 'null');
    if (typeof raw !== 'object' || raw === null || !('name' in raw) || !('body' in raw))
      return null;
    const body = startMcpConnectorOAuthBodySchema.safeParse(raw.body);
    if (typeof raw.name !== 'string' || !body.success) return null;
    const catalogId =
      'catalogId' in raw && typeof raw.catalogId === 'string' ? raw.catalogId : null;
    return { name: raw.name, body: body.data, ...(catalogId !== null ? { catalogId } : {}) };
  } catch {
    return null;
  }
}

function forgetAttempt() {
  try {
    sessionStorage.removeItem(ATTEMPT_KEY);
  } catch (error) {
    console.debug('cairn: recoverable operation failed', error);
  }
}

function landingNotice(t: Translate, reason: string | null, attempt: SignInAttempt | null) {
  const body =
    reason === 'denied'
      ? t('你取消了授权，这次什么都没有保存。')
      : reason === 'state'
        ? t('登录等得太久已经失效，重新接入一次。')
        : reason === 'conflict'
          ? t('授权期间这个连接有了变动，这次授权没有保存。')
          : t('登录没有完成，在下面重新接入一次。');
  return {
    title: attempt !== null ? t('未能连接 {name}', { name: attempt.name }) : t('未能完成登录'),
    body,
    ...(attempt !== null ? { retry: attempt } : {}),
  };
}

function initialTarget(
  ui: FixtureDialog | undefined,
  connectors: readonly McpConnectorRecord[],
): McpDialogTarget | null {
  if (ui === undefined || !['catalog', 'custom', 'manage'].includes(ui.kind)) return null;
  if (ui.kind === 'custom') return { kind: 'custom' };
  if (ui.kind === 'catalog') {
    const entry = mcpCatalogEntry(ui.catalogId);
    return entry === undefined ? null : { kind: 'catalog', entry };
  }
  if (ui.kind !== 'manage') return null;
  const connector = connectors.find((c) => c.id === ui.connectorId);
  return connector === undefined ? null : { kind: 'manage', connector };
}

export function McpServersPage() {
  const { t } = useI18n();
  const [searchParams, setSearchParams] = useSearchParams();
  const fixture = resolveScenario(searchParams);
  const { live, teamId } = useLiveData();
  const active = useEmbeddedShellActive();
  const mutations = useApiMutations(teamId);
  const connectorsQ = useMcpConnectors(teamId, live);
  const localMcpQ = useLocalMcp(teamId, live);
  const composioQ = useComposioApps(teamId, live);
  const machinesQ = useMachines(teamId, live);
  const machines = live ? mapMachines(machinesQ.data ?? []) : (fixture.resources?.machines ?? []);
  const {
    toolkits,
    error: composioSnapshotError,
    retry: retryComposioSnapshot,
  } = useComposioSnapshot();
  const directoryItems = useMemo(() => mergeDirectoryApps(toolkits), [toolkits]);
  const runnerNames = useMemo(() => runnerNamesOf(machines), [machines]);
  const connectors = live ? (connectorsQ.data ?? []) : (fixture.resources?.mcpConnectors ?? []);
  const localMcp = live ? (localMcpQ.data ?? []) : (fixture.resources?.localMcp ?? []);
  const importLocal = mutations.importLocalMcp;
  const importingKey = importLocal.isPending ? (importLocal.variables ?? null) : null;
  const composioConfigured = live ? (composioQ.data?.configured ?? false) : false;
  const customConnectors = useMemo(
    () => connectors.filter((c) => c.catalogId === null),
    [connectors],
  );

  const githubQ = useGithubConnector(teamId, live);
  const githubApp = live ? githubQ.data : fixture.resources?.githubConnector;
  const fixtureDialog = fixture.ui?.mcpDialog;
  const fixtureDevice = fixtureDialog?.kind === 'github-device' ? fixtureDialog.step : undefined;
  const fixtureGithub = connectors.find((c) => c.authKind === 'github-app');

  const shell = useContext(EmbeddedShell);
  const setBreadcrumbTail = shell?.setBreadcrumbTail;
  const layer: Layer = searchParams.get('tab') === 'custom-mcp' ? 'custom-mcp' : 'apps';

  const openCustomMcp = useCallback(() => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.set('tab', 'custom-mcp');
      return next;
    });
  }, [setSearchParams]);

  const closeCustomMcp = useCallback(() => {
    setSearchParams((prev) => {
      const next = new URLSearchParams(prev);
      next.delete('tab');
      return next;
    });
  }, [setSearchParams]);

  useEffect(() => {
    if (layer !== 'custom-mcp') {
      setBreadcrumbTail?.(null);
      return;
    }
    setBreadcrumbTail?.({ label: t('自定义 MCP'), onBack: closeCustomMcp });
    return () => setBreadcrumbTail?.(null);
  }, [layer, closeCustomMcp, setBreadcrumbTail, t]);
  const [composioDialog, setComposioDialog] = useState<{
    open: boolean;
    targetApp: ComposioTargetApp | null;
  }>({ open: false, targetApp: null });

  const [device, setDevice] = useState<DeviceTarget | null>(() =>
    fixtureDevice === undefined
      ? null
      : {
          run: 0,
          ...(fixtureDevice === 'reconnect' && fixtureGithub !== undefined
            ? { connectorId: fixtureGithub.id }
            : {}),
        },
  );
  const [dialog, setDialog] = useState<McpDialogTarget | null>(() =>
    initialTarget(fixtureDialog, connectors),
  );
  const [authorizing, setAuthorizing] = useState<string | null>(
    fixtureDialog?.kind === 'authorizing' ? fixtureDialog.catalogId : null,
  );
  const [signIn, setSignIn] = useState<(McpSignIn & { attempt?: SignInAttempt }) | null>(
    fixtureDialog?.kind === 'confirm'
      ? { name: fixtureDialog.name, host: fixtureDialog.host, authorizationUrl: '#' }
      : null,
  );
  const [notice, setNotice] = useState<SignInNotice | null>(() => {
    if (fixtureDialog?.kind !== 'landing') return null;
    const entry = MCP_CATALOG.find((e) => e.name === fixtureDialog.name);
    return landingNotice(
      t,
      fixtureDialog.reason,
      entry !== undefined ? catalogAttempt(entry) : null,
    );
  });

  useEffect(() => {
    if (!active) return;
    const oauth = searchParams.get('oauth');
    if (oauth === null) return;
    if (oauth === 'error') setNotice(landingNotice(t, searchParams.get('reason'), readAttempt()));
    else {
      setNotice(null);
      forgetAttempt();
    }
    const next = new URLSearchParams(searchParams);
    next.delete('oauth');
    next.delete('reason');
    next.delete('connector');
    setSearchParams(next, { replace: true });
  }, [active, searchParams, setSearchParams, t]);

  const startSignIn = (attempt: SignInAttempt) => {
    setNotice(null);
    const { name } = attempt;
    const entry = attempt.catalogId !== undefined ? mcpCatalogEntry(attempt.catalogId) : undefined;
    const withEntry = entry !== undefined ? { entry } : {};
    if (!live) {
      const host = entry !== undefined ? hostOf(entry.url) : name;
      return setSignIn({ name, host, authorizationUrl: '#', attempt, ...withEntry });
    }
    const failed = (body: string, retry: boolean, error?: unknown) => {
      if (error !== undefined) markErrorSurfaced(error);
      toast.error(t('未能连接 {name}', { name }), {
        description: body,
        ...(retry
          ? {
              action: {
                label: t('重试'),
                onClick: () => startSignIn(attempt),
              },
            }
          : {}),
      });
    };
    setAuthorizing(attemptKey(attempt));
    if (!isDirectOAuthOrigin(window.location.origin)) {
      mutations.startMcpConnectorOAuthRelay.mutate(attempt.body, {
        onSuccess: (relay) => {
          const parsed = URL.parse(relay.authorizationUrl);
          if (
            parsed !== null &&
            parsed.protocol === 'https:' &&
            parsed.searchParams.get('state') === relay.callback.state
          ) {
            setSignIn({
              name,
              host: parsed.host,
              authorizationUrl: relay.authorizationUrl,
              attempt,
              relay: {
                flowId: relay.flowId,
                expiresAt: relay.expiresAt,
                callback: relay.callback,
              },
              ...withEntry,
            });
            return;
          }
          failed(t('未能开始登录，请稍后重试。'), true);
        },
        onError: (error) => {
          const status = error instanceof ApiError ? error.status : null;
          failed(signInError(t, status, name), status !== 400 && status !== 409, error);
        },
        onSettled: () => setAuthorizing(null),
      });
      return;
    }
    mutations.startMcpConnectorOAuth.mutate(attempt.body, {
      onSuccess: ({ authorizationUrl }) =>
        URL.canParse(authorizationUrl) && new URL(authorizationUrl).protocol === 'https:'
          ? setSignIn({
              name,
              host: new URL(authorizationUrl).host,
              authorizationUrl,
              attempt,
              ...withEntry,
            })
          : failed(t('未能开始登录，请稍后重试。'), true),
      onError: (error) => {
        const status = error instanceof ApiError ? error.status : null;
        failed(signInError(t, status, name), status !== 400 && status !== 409, error);
      },
      onSettled: () => setAuthorizing(null),
    });
  };

  const requestSignIn = (request: McpOAuthRequest) => {
    setDialog(null);
    if (request.kind === 'reconnect' && request.connector.authKind === 'github-app') {
      const target = { connectorId: request.connector.id, run: 0 };
      if (live && githubApp?.connectionReady === true)
        return mutations.bindGithubConnector.mutate(request.connector.id, {
          onSuccess: (connector) => setDevice({ ...target, bound: connector }),
          onError: () => setDevice(target),
        });
      return setDevice(target);
    }
    if (request.kind === 'custom') return startSignIn({ name: request.label, body: request });
    startSignIn({
      name: request.connector.label,
      body: { kind: 'reconnect', connectorId: request.connector.id },
      ...(request.connector.catalogId !== null ? { catalogId: request.connector.catalogId } : {}),
    });
  };

  const connectCatalog = (entry: McpCatalogEntry) => {
    if (entry.auth.includes('github-app') && githubApp?.available === true) {
      setNotice(null);
      if (live && githubApp.connectionReady)
        return mutations.bindGithubConnector.mutate(undefined, {
          onSuccess: (connector) => setDevice({ run: 0, bound: connector }),
          onError: () => setDevice({ run: 0 }),
        });
      return setDevice({ run: 0 });
    }
    if (entry.auth.includes('oauth')) return startSignIn(catalogAttempt(entry));
    if (entry.auth.includes('none')) {
      if (live && !mutations.createMcpConnector.isPending)
        mutations.createMcpConnector.mutate(
          {
            kind: 'catalog',
            catalogId: entry.id,
            slug: entry.id,
          },
          { onError: (error) => toastError(t('接入失败，请重试。'), error) },
        );
      return;
    }
    setDialog({ kind: 'catalog', entry });
  };

  const connectComposio = (item: DirectoryAppItem) => {
    const slug = item.composioSlug ?? item.id;
    if (!composioConfigured) {
      setComposioDialog({ open: true, targetApp: { slug, name: item.name } });
      return;
    }
    if (!live) return;
    setAuthorizing(item.id);
    mutations.connectComposioApp.mutate(
      { slug, label: item.name },
      {
        onSuccess: (result) => {
          if (result.status === 'redirect') {
            openExternalUrl(result.authorizationUrl);
          } else {
            toast.success(t('已接入 {name}', { name: item.name }));
          }
        },
        onError: (error) => {
          if (error instanceof ApiError && error.status === 401) {
            setComposioDialog({ open: true, targetApp: { slug, name: item.name } });
            return;
          }
          toastError(t('接入失败，请重试。'), error);
        },
        onSettled: () => setAuthorizing(null),
      },
    );
  };

  return (
    <PageShell route={MCP_HREF} title={t('应用')} selected={MCP_HREF} fixture={fixture}>
      <QueryBoundary
        query={live ? connectorsQ : undefined}
        isEmpty={false}
        errorWins
        loadingLabel={t('正在加载应用')}
        errorTitle={t('应用未能加载')}
        className="mt-2"
        empty={null}
      >
        <SyncHealthBanner machines={machines} className="mt-2 mb-3" />
        {notice !== null && (
          <div className="mt-2 mb-4">
            <NoticeBanner
              tone="danger"
              icon={Ban}
              title={notice.title}
              body={notice.body}
              data-testid="mcp-oauth-error"
              actions={
                <>
                  <Button variant="ghost" size="sm" onClick={() => setNotice(null)}>
                    {t('知道了')}
                  </Button>
                  {notice.retry !== undefined && (
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => notice.retry !== undefined && startSignIn(notice.retry)}
                    >
                      {t('重试')}
                    </Button>
                  )}
                </>
              }
            />
          </div>
        )}

        {layer === 'apps' && (
          <ConnectAppsView
            items={directoryItems}
            connectors={connectors}
            local={localMcp}
            runnerNames={runnerNames}
            authorizing={authorizing}
            importingKey={importingKey}
            onImportLocal={(entry) =>
              importLocal.mutate(entry.key, {
                onSuccess: () => toastSuccess(t('已导入 {name}', { name: entry.name })),
              })
            }
            onConnectCatalog={connectCatalog}
            onConnectComposio={connectComposio}
            onManageConnector={(connector) => setDialog({ kind: 'manage', connector })}
            onOpenPlugins={openCustomMcp}
            catalogError={composioSnapshotError}
            onRetryCatalog={retryComposioSnapshot}
          />
        )}

        {layer === 'custom-mcp' && (
          <CustomMcpView
            customConnectors={customConnectors}
            runnerNames={runnerNames}
            onBack={closeCustomMcp}
            onAddServer={() => setDialog({ kind: 'custom' })}
            onManageConnector={(connector) => setDialog({ kind: 'manage', connector })}
          />
        )}
      </QueryBoundary>

      <McpConnectorDialog
        target={dialog}
        live={live}
        teamId={teamId}
        onClose={() => setDialog(null)}
        onSignIn={requestSignIn}
      />

      <ComposioKeyDialog
        open={composioDialog.open}
        live={live}
        teamId={teamId}
        targetApp={composioDialog.targetApp}
        onClose={() => setComposioDialog({ open: false, targetApp: null })}
      />

      {device !== null && (
        <GithubDeviceDialog
          key={device.run}
          live={live}
          teamId={teamId}
          {...(device.connectorId !== undefined ? { connectorId: device.connectorId } : {})}
          {...(device.bound !== undefined ? { boundConnector: device.bound } : {})}
          installUrl={githubApp?.installUrl ?? null}
          {...(device.run === 0 && fixtureDevice !== undefined ? { fixture: fixtureDevice } : {})}
          {...(fixtureGithub !== undefined ? { fixtureConnector: fixtureGithub } : {})}
          onClose={() => setDevice(null)}
          onRestart={() => setDevice({ ...device, run: device.run + 1 })}
        />
      )}

      {signIn !== null && (
        <McpSignInDialog
          signIn={signIn}
          onLeave={() => signIn.attempt !== undefined && saveAttempt(signIn.attempt)}
          onClose={() => {
            if (live && signIn.relay !== undefined) {
              mutations.cancelMcpConnectorOAuthRelay.mutate({ flowId: signIn.relay.flowId });
            }
            setSignIn(null);
          }}
          onUseToken={(entry) => {
            if (live && signIn.relay !== undefined) {
              mutations.cancelMcpConnectorOAuthRelay.mutate({ flowId: signIn.relay.flowId });
            }
            setSignIn(null);
            setDialog({ kind: 'catalog', entry });
          }}
          onCompleteRelay={async (query) => {
            if (signIn.relay === undefined) return;
            if (!live) {
              setSignIn(null);
              return;
            }
            const result = await mutations.completeMcpConnectorOAuthRelay.mutateAsync({
              flowId: signIn.relay.flowId,
              query,
            });
            if (result.status === 'connected') {
              setNotice(null);
              forgetAttempt();
              setSignIn(null);
              return;
            }
            const failure = landingNotice(t, result.reason, signIn.attempt ?? null);
            throw new Error(failure.body);
          }}
        />
      )}
    </PageShell>
  );
}

function signInError(t: Translate, status: number | null, name: string): string {
  if (status === 409) return t('这个标识已被占用，请先删除旧的连接或更换名称。');
  if (status === 400) return t('{name} 不支持浏览器登录，改用令牌或请求头连接。', { name });
  if (status === 502) return t('{name} 的登录服务没有接受 Cairn 的注册，请稍后重试。', { name });
  return t('未能开始登录，请稍后重试。');
}

function catalogAttempt(entry: McpCatalogEntry): SignInAttempt {
  return {
    name: entry.name,
    catalogId: entry.id,
    body: { kind: 'catalog', catalogId: entry.id, slug: entry.id },
  };
}

function attemptKey({ body }: SignInAttempt): string {
  return body.kind === 'reconnect' ? body.connectorId : body.slug;
}

const hostOf = (url: string) => (URL.canParse(url) ? new URL(url).host : url);
