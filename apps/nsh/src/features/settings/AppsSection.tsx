import { ClippedText } from "../../ui/clipped-text";
import { LITERAL_TEXT } from "../../ui/literal-text";
import { fieldWidth, isPhone } from "../../lib/phone";
import { Clipboard, computed, openUrl, signal, Text, token, View } from "nsh";
import { AlertDialog, Button, Input } from "nsh/base";
import { t } from "../../i18n";
import { buildMcpDirectory, CATEGORY_LABELS, type DirectoryAppEntry, type DirectoryCategory } from "../../lib/mcp-directory";
import { formatConnectorTransport } from "../../lib/settings-presenters";
import {
  addApp,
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
  loadSettingsSection,
  loginApp,
  removeApp,
  settingsCache,
  settingsQuery,
  submitComposioKey,
} from "../../store/app-store";
import { InlineErrorSlot } from "../../ui/feedback";
import { AppBrandTile, Icon } from "../../ui/icons";
import { SkeletonRows } from "../../ui/loading";
import { GlassIconButton, GlassPillGroup, MacButton, SettingsGroup, SettingsRow } from "../../ui/primitives";
import { SHEET_INPUT } from "../../ui/fields";
import { CardGrid, FormSheet, gridCellClass, RowMenuButton, SectionHeader, SheetCard, SheetRow } from "../../ui/settings-parts";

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

function CatalogCell(props: { app: DirectoryAppEntry; index: number; count: number }) {
  const busy = () => connectingAppId() === props.app.id;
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
        class={busy() || isPhone ? "" : "opacity-0 group-hover:opacity-100"}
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
        <View class="flex-row items-center gap-1.5">
          <If when={busy() && props.app.id === "github"}>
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
            busy={busy()}
            disabled={connectingAppId().length > 0 && !busy()}
            onPress={() => void addApp(props.app)}
          />
        </View>
      </View>
    </View>
  );
}

function CatalogGrid(props: { apps: readonly DirectoryAppEntry[] }) {
  return (
    <CardGrid>
      <Each of={props.apps} key={(a) => `${a.source}:${a.id}`}>
        {(app, index) => <CatalogCell app={app()} index={index()} count={props.apps.length} />}
      </Each>
    </CardGrid>
  );
}

function ConnectedRow(props: { app: ConnectedApp }) {
  const needsLogin = () => appNeedsLogin(props.app);
  const state = () => appTrouble(props.app) ?? formatConnectorTransport(props.app.transport);
  const confirmRemove = async () => {
    const answer = await AlertDialog.show({
      title: t("apps.removeTitle", { title: props.app.title }),
      description: t("apps.removeDesc"),
      actions: [
        { id: "cancel", label: t("apps.cancel"), role: "cancel" },
        { id: "delete", label: t("apps.remove"), role: "destructive" },
      ],
    });
    if (answer.action === "delete") await removeApp(props.app.id);
  };
  return (
    <View
      testID={`app-row-${props.app.id}`}
      class="min-h-[52px] flex-row items-center gap-3 border-b-[0.5px] border-hairline py-2 last:border-b-0"
    >
      <AppBrandTile slug={props.app.slug} name={props.app.title} size={26} />
      <View class="min-w-0 flex-1 gap-0.5">
        <ClippedText class="text-[13px] font-medium text-foreground" text={props.app.title} />
        <Text class={`text-[12px] ${needsLogin() || props.app.status === "error" ? "text-status-waiting" : "text-muted-foreground"}`} style={{ numberOfLines: 1 }}>
          {state()}
        </Text>
      </View>
      <If when={needsLogin()}>
        <MacButton testID={`app-login-${props.app.id}`} label={t("apps.relogin")} onPress={() => void loginApp(props.app.id)} />
      </If>
      <RowMenuButton
        testID={`app-menu-${props.app.id}`}
        accessibilityLabel={t("apps.actionsFor", { title: props.app.title })}
        menu={() => [
          { label: t("apps.remove"), symbol: "trash", destructive: true, onSelect: () => void confirmRemove() },
        ]}
      />
    </View>
  );
}

export function ComposioKeySheet() {
  const key = signal("");
  const busy = signal(false);
  const close = () => {
    key.set("");
    composioKeyFor.set(null);
  };
  const submit = async () => {
    busy.set(true);
    if (await submitComposioKey(key())) key.set("");
    busy.set(false);
  };
  return (
    <FormSheet
      testID="composio-sheet"
      open={composioKeyFor() !== null}
      icon={<Icon name="key" size={20} tone="fg" />}
      title={t("apps.addNamed", { name: composioKeyFor()?.name ?? "" })}
      confirm={busy() ? t("apps.composioConfirmBusy") : t("apps.composioConfirm")}
      busy={busy()}
      disabled={key().trim().length < 8}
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
  const close = () => {
    name.set("");
    url.set("");
    customAppOpen.set(false);
  };
  const submit = async () => {
    const title = name().trim();
    await addApp({ source: "remote", id: title, name: title, url: url().trim(), auth: "none" });
    close();
  };
  return (
    <FormSheet
      testID="custom-app-sheet"
      open={customAppOpen()}
      icon={<Icon name="plug" size={20} tone="fg" />}
      title={t("apps.customTitle")}
      confirm={connectingAppId() ? t("apps.customConfirmBusy") : t("apps.add")}
      busy={connectingAppId().length > 0}
      disabled={!/[a-z0-9]/i.test(name()) || !/^https:\/\/\S+$/.test(url().trim())}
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
  const entry = () => settingsCache().apps;
  const query = computed(() => settingsQuery().trim());
  const connected = computed(() => {
    const q = query().toLowerCase();
    return connectedApps().filter((c) => !q || c.title.toLowerCase().includes(q));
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
      <If when={connected().length > 0 && appsCategory() === "all"}>
        <View>
          <SectionHeader title={t("apps.connectedHeading")} />
          <SettingsGroup>
            <Each of={connected()} key={(c) => c.id}>
              {(c) => <ConnectedRow app={c()} />}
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
              <CatalogGrid apps={s().apps} />
            </View>
          )}
        </Each>
      </If>
      <If when={!browsing()}>
        <View>
          <SectionHeader title={appsCategory() === "all" ? t("apps.availableHeading") : CATEGORY_LABELS[appsCategory()]} detail={t("apps.countSuffix", { count: catalog().length })} />
          <If when={catalog().length === 0}>
            <Text class="py-10 text-center text-[13px] text-muted-foreground">{t("apps.emptyMatch")}</Text>
          </If>
          <If when={catalog().length > 0}>
            <CatalogGrid apps={results()} />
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
      </View>
    </View>
  );
}
