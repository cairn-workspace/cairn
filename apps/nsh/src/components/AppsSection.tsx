import { Clipboard, openUrl, signal, Text, token, View } from "nsh";
import { AlertDialog, Button, Input } from "nsh/base";
import { buildMcpDirectory, CATEGORY_LABELS, type DirectoryAppEntry, type DirectoryCategory } from "../lib/mcp-directory";
import { formatConnectorTransport } from "../lib/settings-presenters";
import {
  addApp,
  appsCategory,
  composioKeyFor,
  composioToolkits,
  connectingAppId,
  githubCode,
  loadSettingsSection,
  localPresetFor,
  loginApp,
  openNativeMenu,
  removeApp,
  settingsCache,
  settingsQuery,
  submitComposioKey,
  submitLocalPreset,
} from "../store/app-store";
import { InlineError } from "../ui/feedback";
import { AppBrandTile, Icon } from "../ui/icons";
import { SkeletonRows } from "../ui/loading";
import { GlassIconButton, GlassPillGroup, MacButton, SettingsGroup, SettingsRow } from "../ui/primitives";
import { SHEET_INPUT } from "../ui/fields";
import { CardGrid, FormSheet, gridCellClass, RowMenuButton, SectionHeader, SheetCard, SheetRow } from "../ui/settings-parts";

const PREVIEW_COUNT = 6;
const PAGE_SIZE = 40;

const CATEGORIES = (Object.keys(CATEGORY_LABELS) as (keyof typeof CATEGORY_LABELS)[]).filter(
  (c): c is DirectoryCategory => c !== "all",
);

const customAppOpen = signal(false);

interface ConnectedApp {
  id: string;
  catalogId?: string;
  slug: string;
  title: string;
  transport: string;
  status: string;
}

function connectedApps(): ConnectedApp[] {
  const data = settingsCache().apps?.data;
  const list = Array.isArray(data) ? data : ((data as { connectors?: unknown[] } | undefined)?.connectors ?? []);
  return list.map((item, i) => {
    const r = item as Record<string, unknown>;
    return {
      id: String(r.id ?? i),
      catalogId: typeof r.catalogId === "string" ? r.catalogId : undefined,
      slug: String(r.slug ?? r.label ?? "mcp").toLowerCase(),
      title: String(r.label ?? r.slug ?? "MCP"),
      transport: String(r.transport ?? "mcp"),
      status: String(r.status ?? ""),
    };
  });
}

export function AppsPageActions() {
  return (
    <GlassPillGroup>
      <GlassIconButton
        testID="apps-filter"
        icon="list-filter"
        accessibilityLabel="按分类筛选"
        active={appsCategory() !== "all"}
        menu={() => [
          { label: "全部分类", checked: appsCategory() === "all", onSelect: () => appsCategory.set("all") },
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
        accessibilityLabel="添加自定义应用"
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
      style={{ width: "50%" }}
      class={`group h-[56px] flex-row items-center gap-3 ${gridCellClass(props.index, props.count)}`}
    >
      <If when={props.app.source === "local"}>
        <View
          class="rounded-[8px] border-[0.5px] border-hairline bg-background items-center justify-center shrink-0"
          style={{ width: 26, height: 26, borderCurve: "continuous" }}
        >
          <Icon name="smartphone" size={15} tone="fg" />
        </View>
      </If>
      <If when={props.app.source !== "local"}>
        <AppBrandTile slug={props.app.id} name={props.app.name} logoUrl={props.app.logoUrl} size={26} />
      </If>
      <View class="min-w-0 flex-1 gap-0.5">
        <View class="flex-row items-center gap-1.5 min-w-0">
          <Text class="text-[13px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
            {props.app.name}
          </Text>
          <If when={props.app.source === "local"}>
            <View class="rounded-[4px] bg-secondary px-1.5 py-[1px] shrink-0">
              <Text class="text-[10px] font-medium text-muted-foreground">本机</Text>
            </View>
          </If>
        </View>
        <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
          {props.app.description || props.app.categories.map((c) => CATEGORY_LABELS[c]).join(" · ")}
        </Text>
      </View>
      <View
        class={busy() ? "" : "opacity-0 group-hover:opacity-100"}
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
        <MacButton
          testID={`catalog-add-${props.app.id}`}
          accessibilityLabel={`添加 ${props.app.name}`}
          label="添加"
          busy={busy()}
          disabled={connectingAppId().length > 0 && !busy()}
          onPress={() =>
            void addApp(
              props.app.localPreset
                ? {
                    source: "local",
                    id: props.app.id,
                    name: props.app.name,
                    url: props.app.localPreset.docsUrl,
                    auth: props.app.auth,
                    command: props.app.localPreset.command,
                    args: props.app.localPreset.args,
                  }
                : props.app,
            )
          }
        />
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
  const needsLogin = () => props.app.status === "needs_auth" || props.app.status === "revoked";
  const state = () => {
    if (needsLogin()) return "需要重新登录";
    return props.app.status === "error" ? "连接出错" : formatConnectorTransport(props.app.transport);
  };
  const confirmRemove = async () => {
    const answer = await AlertDialog.show({
      title: `移除「${props.app.title}」？`,
      description: "移除后 Agent 不能再使用它，需要时可以重新添加。",
      actions: [
        { id: "cancel", label: "取消", role: "cancel" },
        { id: "delete", label: "移除", role: "destructive" },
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
        <Text class="text-[13px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
          {props.app.title}
        </Text>
        <Text class={`text-[12px] ${needsLogin() || props.app.status === "error" ? "text-status-waiting" : "text-muted-foreground"}`} style={{ numberOfLines: 1 }}>
          {state()}
        </Text>
      </View>
      <RowMenuButton
        testID={`app-menu-${props.app.id}`}
        accessibilityLabel={`${props.app.title} 的操作`}
        onPress={() =>
          openNativeMenu([
            needsLogin() && { label: "重新登录", symbol: "arrow.clockwise", onSelect: () => void loginApp(props.app.id) },
            { label: "移除", symbol: "trash", destructive: true, onSelect: () => void confirmRemove() },
          ])
        }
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
      title={`添加 ${composioKeyFor()?.name ?? ""}`}
      confirm={busy() ? "验证中…" : "继续"}
      busy={busy()}
      disabled={key().trim().length < 8}
      onConfirm={() => void submit()}
      onClose={close}
    >
      <SheetCard>
        <SheetRow label="Composio 密钥" hint="这个应用通过 Composio 连接，只需要填一次">
          <Input
            testID="composio-key"
            autoFocus
            masked
            value={key()}
            onChange={(e) => key.set(e.value)}
            class={SHEET_INPUT}
            style={{ width: 220 }}
          />
        </SheetRow>
      </SheetCard>
      <Button onPress={() => void openUrl("https://app.composio.dev/developers")} class="self-start px-1 pt-3 hover:opacity-70">
        <Text class="text-[12px] text-muted-foreground underline">在 Composio 网站获取密钥</Text>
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
      title="添加自定义应用"
      confirm={connectingAppId() ? "连接中…" : "添加"}
      busy={connectingAppId().length > 0}
      disabled={!/[a-z0-9]/i.test(name()) || !/^https:\/\/\S+$/.test(url().trim())}
      onConfirm={() => void submit()}
      onClose={close}
    >
      <SheetCard>
        <SheetRow label="名称">
          <Input
            testID="custom-app-name"
            autoFocus
            value={name()}
            onChange={(e) => name.set(e.value)}
            placeholder="my-server"
            class={SHEET_INPUT}
            style={{ width: 260 }}
          />
        </SheetRow>
        <SheetRow label="MCP 地址" hint="需要登录的，添加后点“重新登录”">
          <Input
            testID="custom-app-url"
            value={url()}
            onChange={(e) => url.set(e.value)}
            placeholder="https://example.com/mcp"
            class={SHEET_INPUT}
            style={{ width: 260 }}
          />
        </SheetRow>
      </SheetCard>
    </FormSheet>
  );
}

export function LocalMcpSheet() {
  const commandEdit = signal<string | null>(null);
  const argsEdit = signal<string | null>(null);
  const entry = () => localPresetFor();
  const preset = () =>
    buildMcpDirectory([]).find((item) => item.id === entry()?.id)?.localPreset;
  const commandValue = () => commandEdit() ?? entry()?.command ?? "";
  const argsValue = () => argsEdit() ?? (entry()?.args?.join(" ") ?? "");
  const close = () => {
    commandEdit.set(null);
    argsEdit.set(null);
    localPresetFor.set(null);
  };
  const submit = async () => {
    if (await submitLocalPreset({ command: commandValue(), args: argsValue() })) {
      commandEdit.set(null);
      argsEdit.set(null);
    }
  };
  return (
    <FormSheet
      testID="local-mcp-sheet"
      open={entry() !== null}
      icon={<Icon name="smartphone" size={20} tone="fg" />}
      title={`配置本机 ${entry()?.name ?? ""}`}
      confirm={connectingAppId() ? "添加中…" : "一键启用"}
      busy={connectingAppId().length > 0}
      disabled={commandValue().trim().length === 0}
      onConfirm={() => void submit()}
      onClose={close}
    >
      <SheetCard>
        <SheetRow label="启动命令" hint={preset()?.hint ?? "通过本机 stdio MCP 运行"}>
          <Input
            testID="local-mcp-command"
            value={commandValue()}
            onChange={(e) => commandEdit.set(e.value)}
            placeholder="npx"
            class={SHEET_INPUT}
            style={{ width: 240 }}
          />
        </SheetRow>
        <SheetRow label="参数">
          <Input
            testID="local-mcp-args"
            value={argsValue()}
            onChange={(e) => argsEdit.set(e.value)}
            placeholder="-y @mobilenext/mobile-mcp@latest"
            class={SHEET_INPUT}
            style={{ width: 240 }}
          />
        </SheetRow>
      </SheetCard>
      <If when={Boolean(preset()?.docsUrl)}>
        <Button onPress={() => void openUrl(preset()!.docsUrl)} class="self-start px-1 pt-3 hover:opacity-70">
          <Text class="text-[12px] text-muted-foreground underline">查看 GitHub 项目与安装说明</Text>
        </Button>
      </If>
    </FormSheet>
  );
}

export function GithubCodeSheet() {
  return (
    <FormSheet
      testID="github-sheet"
      open={githubCode() !== null}
      icon={<AppBrandTile slug="github" name="GitHub" size={24} />}
      title="在浏览器里完成 GitHub 授权"
      confirm="复制代码并打开网页"
      onConfirm={() => {
        const code = githubCode();
        if (!code) return;
        void Clipboard.writeText(code.code);
        void openUrl(code.url);
      }}
      onClose={() => githubCode.set(null)}
    >
      <SheetCard>
        <SheetRow label="输入这个代码" hint="授权完成后这里会自动更新">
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
  const query = () => settingsQuery().trim();
  const connected = () => {
    const q = query().toLowerCase();
    return connectedApps().filter((c) => !q || c.title.toLowerCase().includes(q));
  };
  const catalog = () =>
    buildMcpDirectory(connectedApps(), { query: query(), category: appsCategory(), composio: composioToolkits() });
  const browsing = () => query().length === 0 && appsCategory() === "all";
  const sections = () => {
    const all = catalog();
    const popular = all.filter((a) => a.source !== "local").slice(0, PREVIEW_COUNT);
    const localPresets = all.filter((a) => a.source === "local");
    const shown = new Set([...popular, ...localPresets].map((a) => a.key));
    return [
      { id: "popular", title: "热门", total: popular.length, apps: popular },
      ...(localPresets.length > 0
        ? [{ id: "local", title: "本机预置", total: localPresets.length, apps: localPresets }]
        : []),
      ...CATEGORIES.map((c) => {
        const inCategory = all.filter((a) => a.categories[0] === c && !shown.has(a.key));
        return { id: c as string, title: CATEGORY_LABELS[c], total: inCategory.length, apps: inCategory.slice(0, PREVIEW_COUNT) };
      }),
    ].filter((s) => s.apps.length > 0);
  };
  const results = () => catalog().slice(0, visibleCount());

  return (
    <View testID="settings-apps-section" class="gap-5">
      <If when={Boolean(entry()?.error)}>
        <InlineError
          testID="apps-load-error"
          message="读取失败"
          detail={entry()?.error ?? ""}
          onRetry={() => void loadSettingsSection("apps")}
        />
      </If>
      <If when={entry()?.loading && connectedApps().length === 0}>
        <SkeletonRows label="正在读取已连接应用" />
      </If>
      <If when={connected().length > 0 && appsCategory() === "all"}>
        <View>
          <SectionHeader title="已连接" />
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
                        label: "查看全部",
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
          <SectionHeader title={appsCategory() === "all" ? "可以添加的应用" : CATEGORY_LABELS[appsCategory()]} detail={`${catalog().length} 个`} />
          <If when={catalog().length === 0}>
            <Text class="py-10 text-center text-[13px] text-muted-foreground">没有匹配的应用</Text>
          </If>
          <If when={catalog().length > 0}>
            <CatalogGrid apps={results()} />
          </If>
          <If when={catalog().length > results().length}>
            <MacButton
              testID="apps-load-more-btn"
             
              label="显示更多"
              onPress={() => visibleCount.update((n) => n + PAGE_SIZE)}
              class="mt-3 self-center"
            />
          </If>
        </View>
      </If>
      <ComposioKeySheet />
      <LocalMcpSheet />
      <GithubCodeSheet />
      <CustomAppSheet />
    </View>
  );
}
