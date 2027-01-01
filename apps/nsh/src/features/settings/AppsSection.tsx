import { ClippedText } from "../../ui/clipped-text";
import { LITERAL_TEXT } from "../../ui/literal-text";
import { fieldWidth, isPhone } from "../../lib/phone";
import { Clipboard, computed, openUrl, signal, Text, token, View } from "nsh";
import { AlertDialog, Button, Input } from "nsh/base";
import { t } from "../../i18n";
import { buildMcpDirectory, CATEGORY_LABELS, type DirectoryAppEntry, type DirectoryCategory } from "../../lib/mcp-directory";
import { githubPermissionsText } from "../../lib/github-permissions";
import { formatConnectorTransport } from "../../lib/settings-presenters";
import {
  appNeedsLogin,
  appsCategory,
  appTrouble,
  cancelGithubAuth,
  composioKeyFor,
  composioToolkits,
  type ConnectedApp,
  connectedApps,
  connectingAppId,
  githubCode,
  githubConnectionStatus,
  loadSettingsSection,
  settingsCache,
  settingsQuery,
} from "../../store/app-store";
import {
  addAppResult,
  cancelPendingAppOAuth,
  cancelPendingGithubPermissions,
  loginAppResult,
  pendingGithubPermissions,
  pendingOAuthApps,
  removeAppResult,
  startGithubPermissionsUpdate,
  submitComposioKeyResult,
} from "../../store/app-store/settings";
import { type FallibleAction, useFallibleAction } from "../../ui/fallible-action";
import { InlineErrorSlot } from "../../ui/feedback";
import { AppBrandTile, Icon } from "../../ui/icons";
import { SkeletonRows, Spinner } from "../../ui/loading";
import { GlassIconButton, GlassPillGroup, MacButton, SettingsGroup, SettingsRow } from "../../ui/primitives";
import { SHEET_INPUT } from "../../ui/fields";
import { CardGrid, FormSheet, gridCellClass, RowMenuButton, SectionHeader, SheetCard, SheetRow } from "../../ui/settings-parts";
import { ConnectorDetailSheet } from "./ConnectorDetailSheet";

const PREVIEW_COUNT = 6;
const PAGE_SIZE = 40;

const CATEGORIES = (Object.keys(CATEGORY_LABELS) as (keyof typeof CATEGORY_LABELS)[]).filter(
  (c): c is DirectoryCategory => c !== "all",
);

const customAppOpen = signal(false);

export function AppsPageActions() {
  return (
    <GlassPillGroup>
      <GlassIconButton
        testID="apps-filter"
        icon="list-filter"
        accessibilityLabel={t("apps.filterLabel")}
        active={appsCategory() !== "all"}
        menu={() => [
          { label: t("apps.allCategories"), checked: appsCategory() === "all", onSelect: () => appsCategory.set("all") },
          { type: "separator" },
          ...CATEGORIES.map((c) => ({
            label: CATEGORY_LABELS[c],
            checked: appsCategory() === c,
            onSelect: () => appsCategory.set(c),
          })),
        ]}
      />
      <GlassIconButton
        testID="apps-custom"
        icon="plus"
        accessibilityLabel={t("apps.addCustomLabel")}
        onPress={() => customAppOpen.set(true)}
      />
    </GlassPillGroup>
  );
}

function CatalogCell(props: {
  app: DirectoryAppEntry;
  index: number;
  count: number;
  action: FallibleAction<string>;
}) {
  const pendingOAuth = () => pendingOAuthApps().get(props.app.id) ?? null;
  const starting = () => connectingAppId() === props.app.id || props.action.pendingKey() === `add:${props.app.id}`;
  const waitingOAuth = () => pendingOAuth() !== null;
  const visible = () => starting() || waitingOAuth() || isPhone;
  const startConnect = () => {
    void props.action.run(() => addAppResult(props.app), {
      key: `add:${props.app.id}`,
      fallbackError: t("storeSettings.connectAppFailed", { name: props.app.name }),
    });
  };
  return (
    <View
      testID={`catalog-${props.app.id}`}
      style={{ width: isPhone ? "100%" : "50%" }}
      class={isPhone ? "group min-h-[56px] flex-row items-center gap-3 border-b-[0.5px] border-hairline py-2 last:border-b-0" : `group h-[56px] flex-row items-center gap-3 ${gridCellClass(props.index, props.count)}`}
    >
      <AppBrandTile slug={props.app.id} name={props.app.name} logoUrl={props.app.logoUrl} size={26} />
      <View class="min-w-0 flex-1 gap-0.5">
        <ClippedText class="text-[13px] font-medium text-foreground" text={props.app.name} />
        <ClippedText class="text-[12px] text-muted-foreground" text={props.app.description || props.app.categories.map((c) => CATEGORY_LABELS[c]).join(" · ")} />
      </View>
      <View
        testID={`catalog-actions-${props.app.id}`}
        class={visible() ? "" : "opacity-0 group-hover:opacity-100"}
        style={{
          position: "absolute",
          right: 0,
          top: 0,
          bottom: 0,
          paddingRight: props.index % 2 === 0 ? 10 : 0,
          paddingLeft: 36,
          justifyContent: "center",
          backgroundImage: `linear-gradient(90deg, ${token("card").slice(0, 7)}00, ${token("card")} 45%)`,
          transitionProperty: "opacity",
          transitionDuration: "120ms",
        }}
      >
        <If
          when={waitingOAuth()}
          else={
            <View class="flex-row items-center gap-1.5">
              <If when={starting() && props.app.id === "github"}>
                <MacButton
                  testID={`catalog-cancel-${props.app.id}`}
                  label={t("githubRepo.cancel")}
                  onPress={cancelGithubAuth}
                />
              </If>
              <MacButton
                testID={`catalog-add-${props.app.id}`}
                accessibilityLabel={t("apps.addNamed", { name: props.app.name })}
                label={t("apps.add")}
                busy={starting()}
                disabled={(connectingAppId().length > 0 && !starting()) || (props.action.pending() && !starting())}
                onPress={startConnect}
              />
            </View>
          }
        >
          <View testID={`catalog-pending-${props.app.id}`} class="flex-row items-center gap-1.5">
            <View class="flex-row items-center gap-1 pr-0.5">
              <Spinner size={11} />
              <Text class="text-[11px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                {t("apps.waitingAuth")}
              </Text>
            </View>
            <MacButton
              testID={`catalog-reopen-${props.app.id}`}
              label={t("apps.reopenAuth")}
              onPress={() => {
                const entry = pendingOAuth();
                if (entry) void openUrl(entry.url);
              }}
            />
            <MacButton
              testID={`catalog-cancel-${props.app.id}`}
              label={t("apps.cancel")}
              onPress={() => cancelPendingAppOAuth(props.app.id)}
            />
          </View>
        </If>
      </View>
    </View>
  );
}

function CatalogGrid(props: { apps: readonly DirectoryAppEntry[]; action: FallibleAction<string> }) {
  return (
    <CardGrid>
      <Each of={props.apps} key={(a) => `${a.source}:${a.id}`}>
        {(app, index) => <CatalogCell app={app()} index={index()} count={props.apps.length} action={props.action} />}
      </Each>
    </CardGrid>
  );
}

function ConnectedRow(props: {
  app: ConnectedApp;
  action: FallibleAction<string>;
  onInspect: (app: ConnectedApp) => void;
}) {
  const needsLogin = () => appNeedsLogin(props.app);
  const pendingReauth = () => pendingOAuthApps().get(props.app.id) ?? null;
  const loggingIn = () => props.action.pendingKey() === `login:${props.app.id}`;
  const removing = () => props.action.pendingKey() === `remove:${props.app.id}`;
  const githubPerms = () => {
    if (props.app.slug !== "github") return null;
    const status = githubConnectionStatus();
    if (!status?.connected || !status.missingPermissions?.length || !status.updatePermissionsUrl) return null;
    return {
      missing: status.missingPermissions,
      url: status.updatePermissionsUrl,
    };
  };
  const state = () => {
    const perms = githubPerms();
    if (perms) return t("apps.missingGithubPermissions", { permissions: githubPermissionsText(perms.missing) });
    return appTrouble(props.app) ?? formatConnectorTransport(props.app.transport);
  };
  const startLogin = () => {
    void props.action.run(() => loginAppResult(props.app.id), {
      key: `login:${props.app.id}`,
      fallbackError: t("storeSettings.openLoginFailed"),
    });
  };
  const confirmRemove = async () => {
    const answer = await AlertDialog.show({
      title: t("apps.removeTitle", { title: props.app.title }),
      description: t("apps.removeDesc"),
      actions: [
        { id: "cancel", label: t("apps.cancel"), role: "cancel" },
        { id: "delete", label: t("apps.remove"), role: "destructive" },
      ],
    });
    if (answer.action === "delete") {
      await props.action.run(() => removeAppResult(props.app.id), {
        key: `remove:${props.app.id}`,
        fallbackError: t("storeSettings.removeFailed"),
      });
    }
  };
  return (
    <View
      testID={`app-row-${props.app.id}`}
      class="min-h-[52px] flex-row items-center gap-3 border-b-[0.5px] border-hairline py-2 last:border-b-0"
    >
      <Button
        testID={`app-inspect-${props.app.id}`}
        onPress={() => props.onInspect(props.app)}
        style={{ borderCurve: "continuous" }}
        class="min-w-0 flex-1 flex-row items-center gap-3 rounded-[8px] px-1 py-0.5 hover:bg-foreground/[0.055]"
      >
        <AppBrandTile slug={props.app.slug} name={props.app.title} size={26} />
        <View class="min-w-0 flex-1 gap-0.5">
          <ClippedText class="text-[13px] font-medium text-foreground" text={props.app.title} />
          <Text class={`text-[12px] ${needsLogin() || props.app.status === "error" || githubPerms() !== null ? "text-status-waiting" : "text-muted-foreground"}`} style={{ numberOfLines: 1 }}>
            {state()}
          </Text>
        </View>
      </Button>
      <If when={pendingReauth() !== null}>
        <View class="flex-row items-center gap-1.5">
          <Spinner size={11} />
          <Text class="text-[11px] text-muted-foreground">{t("apps.waitingAuth")}</Text>
          <MacButton
            testID={`app-cancel-auth-${props.app.id}`}
            label={t("apps.cancel")}
            onPress={() => cancelPendingAppOAuth(props.app.id)}
          />
        </View>
      </If>
      <If when={githubPerms() !== null && pendingReauth() === null && pendingGithubPermissions() !== null}>
        <View testID="github-permissions-pending" class="flex-row items-center gap-1.5">
          <Spinner size={11} />
          <Text class="text-[11px] text-muted-foreground">{t("apps.waitingAuth")}</Text>
          <MacButton
            testID="github-reopen-permissions-btn"
            label={t("apps.reopenAuth")}
            onPress={() => {
              const url = pendingGithubPermissions()?.url ?? githubPerms()?.url;
              if (url) void openUrl(url);
            }}
          />
          <MacButton
            testID="github-cancel-permissions-btn"
            label={t("apps.cancel")}
            onPress={() => cancelPendingGithubPermissions()}
          />
        </View>
      </If>
      <If when={githubPerms() !== null && pendingReauth() === null && pendingGithubPermissions() === null}>
        <MacButton
          testID="github-update-permissions-btn"
          label={t("apps.updateGithubPermissions")}
          onPress={() => {
            const url = githubPerms()?.url;
            if (url) startGithubPermissionsUpdate(url);
          }}
        />
      </If>
      <If when={needsLogin() && pendingReauth() === null}>
        <MacButton
          testID={`app-login-${props.app.id}`}
          label={t("apps.relogin")}
          busy={loggingIn()}
          disabled={props.action.pending()}
          onPress={startLogin}
        />
      </If>
      <RowMenuButton
        testID={`app-menu-${props.app.id}`}
        accessibilityLabel={t("apps.actionsFor", { title: props.app.title })}
        menu={() => [
          { label: t("apps.remove"), symbol: "trash", destructive: true, disabled: removing() || props.action.pending(), onSelect: () => void confirmRemove() },
        ]}
      />
    </View>
  );
}

export function ComposioKeySheet() {
  const key = signal("");
  const submitAction = useFallibleAction({ resetOn: () => [composioKeyFor()?.id, key()] });
  const close = () => {
    key.set("");
    submitAction.clearError();
    composioKeyFor.set(null);
  };
  const submit = async () => {
    const ok = await submitAction.run(() => submitComposioKeyResult(key()), {
      fallbackError: t("storeSettings.keyInvalid"),
    });
    if (ok) key.set("");
  };
  return (
    <FormSheet
      testID="composio-sheet"
      open={composioKeyFor() !== null}
      icon={<Icon name="key" size={20} tone="fg" />}
      title={t("apps.addNamed", { name: composioKeyFor()?.name ?? "" })}
      confirm={submitAction.pending() ? t("apps.composioConfirmBusy") : t("apps.composioConfirm")}
      busy={submitAction.pending()}
      disabled={key().trim().length < 8}
      error={submitAction.error()}
      onDismissError={submitAction.clearError}
      onConfirm={() => void submit()}
      onClose={close}
    >
      <SheetCard>
        <SheetRow label={t("apps.composioKeyLabel")} hint={t("apps.composioKeyHint")}>
          <Input
            {...LITERAL_TEXT} testID="composio-key"
            autoFocus
            masked
            value={key()}
            onChange={(e) => key.set(e.value)}
            class={SHEET_INPUT}
            style={{ width: fieldWidth(220) }}
          />
        </SheetRow>
      </SheetCard>
      <Button onPress={() => void openUrl("https://app.composio.dev/developers")} class="self-start px-1 pt-3 hover:opacity-70">
        <Text class="text-[12px] text-muted-foreground underline">{t("apps.composioGetKey")}</Text>
      </Button>
    </FormSheet>
  );
}

function CustomAppSheet() {
  const name = signal("");
  const url = signal("");
  const submitAction = useFallibleAction({ resetOn: () => [customAppOpen(), name(), url()] });
  const close = () => {
    name.set("");
    url.set("");
    submitAction.clearError();
    customAppOpen.set(false);
  };
  const submit = async () => {
    const title = name().trim();
    const ok = await submitAction.run(
      () => addAppResult({ source: "remote", id: title, name: title, url: url().trim(), auth: "none" }),
      { fallbackError: t("storeSettings.connectAppFailed", { name: title }) },
    );
    if (ok) close();
  };
  return (
    <FormSheet
      testID="custom-app-sheet"
      open={customAppOpen()}
      icon={<Icon name="plug" size={20} tone="fg" />}
      title={t("apps.customTitle")}
      confirm={submitAction.pending() ? t("apps.customConfirmBusy") : t("apps.add")}
      busy={submitAction.pending()}
      disabled={!/[a-z0-9]/i.test(name()) || !/^https:\/\/\S+$/.test(url().trim())}
      error={submitAction.error()}
      onDismissError={submitAction.clearError}
      onConfirm={() => void submit()}
      onClose={close}
    >
      <SheetCard>
        <SheetRow label={t("apps.nameLabel")}>
          <Input
            {...LITERAL_TEXT} testID="custom-app-name"
            autoFocus
            value={name()}
            onChange={(e) => name.set(e.value)}
            placeholder="my-server"
            class={SHEET_INPUT}
            style={{ width: fieldWidth(260) }}
          />
        </SheetRow>
        <SheetRow label={t("apps.mcpUrlLabel")} hint={t("apps.mcpUrlHint")}>
          <Input
            {...LITERAL_TEXT} testID="custom-app-url"
            value={url()}
            onChange={(e) => url.set(e.value)}
            placeholder="https://example.com/mcp"
            class={SHEET_INPUT}
            style={{ width: fieldWidth(260) }}
          />
        </SheetRow>
      </SheetCard>
    </FormSheet>
  );
}

export function GithubCodeSheet() {
  return (
    <FormSheet
      testID="github-sheet"
      open={githubCode() !== null}
      icon={<AppBrandTile slug="github" name="GitHub" size={24} />}
      title={t("apps.githubAuthTitle")}
      confirm={t("apps.githubAuthConfirm")}
      onConfirm={() => {
        const code = githubCode();
        if (!code) return;
        void Clipboard.writeText(code.code);
        void openUrl(code.url);
      }}
      onClose={cancelGithubAuth}
    >
      <SheetCard>
        <SheetRow label={t("apps.githubCodeLabel")} hint={t("apps.githubCodeHint")}>
          <Text class="font-mono text-[18px] font-semibold text-foreground" style={{ userSelect: "text" }}>
            {githubCode()?.code ?? ""}
          </Text>
        </SheetRow>
      </SheetCard>
    </FormSheet>
  );
}

export function AppsSection() {
  const visibleCount = signal(PAGE_SIZE);
  const selectedConnectorId = signal<string | null>(null);
  const appsAction = useFallibleAction<string>();
  const entry = () => settingsCache().apps;
  const query = computed(() => settingsQuery().trim());
  const connected = computed(() => {
    const q = query().toLowerCase();
    return connectedApps().filter((c) => !q || c.title.toLowerCase().includes(q));
  });
  const selectedConnector = computed(() => {
    const id = selectedConnectorId();
    if (!id) return null;
    return connectedApps().find((c) => c.id === id) ?? null;
  });
  const catalog = computed(() =>
    buildMcpDirectory(connectedApps(), { query: query(), category: appsCategory(), composio: composioToolkits() }),
  );
  const browsing = computed(() => query().length === 0 && appsCategory() === "all");
  const sections = computed(() => {
    const all = catalog();
    const popular = all.slice(0, PREVIEW_COUNT);
    const shown = new Set(popular.map((a) => a.key));
    return [
      { id: "popular", title: t("apps.popular"), total: popular.length, apps: popular },
      ...CATEGORIES.map((c) => {
        const inCategory = all.filter((a) => a.categories[0] === c && !shown.has(a.key));
        return { id: c as string, title: CATEGORY_LABELS[c], total: inCategory.length, apps: inCategory.slice(0, PREVIEW_COUNT) };
      }),
    ].filter((s) => s.apps.length > 0);
  });
  const results = computed(() => catalog().slice(0, visibleCount()));

  return (
    <View testID="settings-apps-section">
      <InlineErrorSlot
        testID="apps-load-error"
        message={entry()?.error ? t("apps.loadError") : null}
        detail={entry()?.error || undefined}
        onRetry={() => void loadSettingsSection("apps")}
        class="pb-5"
      />
      <View class="gap-5">
      <If when={entry()?.loading && connectedApps().length === 0}>
        <SkeletonRows label={t("apps.loading")} />
      </If>
      <InlineErrorSlot
        testID="apps-action-error"
        compact
        message={appsAction.error()}
        updatePermissionsUrl={appsAction.updatePermissionsUrl()}
        onDismiss={appsAction.clearError}
      />
      <If when={connected().length > 0 && appsCategory() === "all"}>
        <View>
          <SectionHeader title={t("apps.connectedHeading")} />
          <SettingsGroup>
            <Each of={connected()} key={(c) => c.id}>
              {(c) => (
                <ConnectedRow
                  app={c()}
                  action={appsAction}
                  onInspect={(app) => selectedConnectorId.set(app.id)}
                />
              )}
            </Each>
          </SettingsGroup>
        </View>
      </If>
      <If when={browsing()}>
        <Each of={sections()} key={(s) => s.id}>
          {(s) => (
            <View>
              <SectionHeader
                title={s().title}
                detail={s().id === "popular" ? t("apps.catalogNotConnectedHint") : t("apps.catalogNotConnected")}
                action={
                  s().total > s().apps.length
                    ? {
                        label: t("apps.seeAll"),
                        testID: `apps-see-all-${s().id}`,
                        onPress: () => appsCategory.set(s().id as DirectoryCategory),
                      }
                    : undefined
                }
              />
              <CatalogGrid apps={s().apps} action={appsAction} />
            </View>
          )}
        </Each>
      </If>
      <If when={!browsing()}>
        <View>
          <SectionHeader
            title={appsCategory() === "all" ? t("apps.availableHeading") : CATEGORY_LABELS[appsCategory()]}
            detail={t("apps.catalogNotConnectedCount", { count: catalog().length })}
          />
          <If when={catalog().length === 0}>
            <Text class="py-10 text-center text-[13px] text-muted-foreground">{t("apps.emptyMatch")}</Text>
          </If>
          <If when={catalog().length > 0}>
            <CatalogGrid apps={results()} action={appsAction} />
          </If>
          <If when={catalog().length > results().length}>
            <MacButton
              testID="apps-load-more-btn"
             
              label={t("apps.showMore")}
              onPress={() => visibleCount.update((n) => n + PAGE_SIZE)}
              class="mt-3 self-center"
            />
          </If>
        </View>
      </If>
      <ComposioKeySheet />
      <CustomAppSheet />
      <ConnectorDetailSheet app={selectedConnector()} onClose={() => selectedConnectorId.set(null)} />
      </View>
    </View>
  );
}
