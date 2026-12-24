import { cleanup, colorScheme, openUrl, signal, Text, View } from "nsh";
import { AlertDialog, Button, Input } from "nsh/base";
import { WEB_SEARCH_PROVIDER_META } from "../../../../packages/shared/src/web-search";
import type { WebProvider, WebSearchProviderStatus } from "../api/web-search";
import { showToast } from "../lib/toast";
import { chosenRoute, routeChoices, routeLine, searchOrder } from "../lib/web-search";
import { checkSearchEngine, loadWebSearch, saveWebSearch, webSearch, webSearchError } from "../store/web-search";
import { ConnectionTest } from "../ui/connection-test";
import { InlineError } from "../ui/feedback";
import { SHEET_INPUT } from "../ui/fields";
import { Icon, Mark } from "../ui/icons";
import { SkeletonRows } from "../ui/loading";
import { CONTROL_FILL, MacButton, PopUpButton, SettingsGroup, SettingsRow, StatusDot } from "../ui/primitives";
import { SEARCH_ENGINE_MARKS } from "../ui/search-engine-marks";
import { FormSheet, SheetButton, SheetCard, SheetRow, ToggleSwitch } from "../ui/settings-parts";

const DETAILS: Record<WebProvider, string> = {
  tavily: "给 Agent 用的搜索，返回摘要和正文",
  brave: "独立索引，网页和新闻",
  exa: "按意思找，适合查技术资料",
  perplexity: "实时网页结果",
  serper: "Google 的搜索结果",
  firecrawl: "搜索并带回网页正文",
  bocha: "中文网页",
  jina: "搜索并带回网页正文",
  searxng: "自己部署的搜索服务，不需要密钥",
};

const editing = signal<WebSearchProviderStatus | null>(null);

export function EngineIconBadge(props: { id: string }) {
  const src = () => {
    const entry = SEARCH_ENGINE_MARKS[props.id];
    if (!entry) return "";
    return colorScheme() === "dark" ? entry.dark : entry.light;
  };
  return (
    <View
      style={{ borderCurve: "continuous" }}
      class="h-7 w-7 shrink-0 items-center justify-center rounded-[7px] border-[0.5px] border-hairline bg-background"
    >
      <Mark src={src()} style={{ width: 17, height: 17 }} />
    </View>
  );
}

export function KeyPageButton(props: { engine: WebProvider }) {
  const { label, keyPage } = WEB_SEARCH_PROVIDER_META[props.engine];
  return (
    <If when={keyPage}>
      {(page) => (
        <Button
          testID="open-key-page"
          onPress={() => void openUrl(page())}
          class={`h-[30px] shrink-0 flex-row items-center gap-1.5 rounded-full pl-3.5 pr-3 ${CONTROL_FILL}`}
        >
          <Text class="text-[13px] text-foreground">{`去 ${label} 复制`}</Text>
          <Icon name="external-link" size={12} tone="muted" />
        </Button>
      )}
    </If>
  );
}

function engineStanding(engine: WebSearchProviderStatus): { label: string; on: boolean } {
  if (!engine.configured) return { label: "未配置", on: false };
  return engine.enabled ? { label: "已配置", on: true } : { label: "已停用", on: false };
}

function EngineSheet(props: { engine: WebSearchProviderStatus }) {
  const engine = props.engine;
  const key = signal("");
  const address = signal(engine.baseUrl ?? "");
  const enabled = signal(engine.enabled);
  const busy = signal(false);
  const failure = signal("");
  const typedKey = () => key().trim();
  const typedAddress = () => address().trim();
  const complete = () => (engine.requiresBaseUrl ? typedAddress().length > 0 : engine.hasApiKey || typedKey().length > 0);
  const changed = () =>
    typedKey().length > 0 || (engine.requiresBaseUrl && typedAddress() !== (engine.baseUrl ?? "")) || (engine.configured && enabled() !== engine.enabled);
  const close = () => editing.set(null);
  const typed = () => ({
    ...(typedKey() ? { apiKey: typedKey() } : {}),
    ...(engine.requiresBaseUrl ? { baseUrl: typedAddress() } : {}),
  });
  const store = async (body: Parameters<typeof saveWebSearch>[0], done: string) => {
    failure.set("");
    busy.set(true);
    const problem = await saveWebSearch(body);
    busy.set(false);
    if (problem) {
      failure.set(problem);
      return;
    }
    close();
    showToast(done, { tone: "ok" });
  };
  const save = () => store({ engines: { [engine.provider]: { enabled: engine.configured ? enabled() : true, ...typed() } } }, `已保存 ${engine.label}`);
  const remove = async () => {
    const answer = await AlertDialog.show({
      title: `移除 ${engine.label}？`,
      description: engine.hasApiKey ? "保存的密钥会从服务器删除，要再用时需要重新填写。" : "保存的地址会从服务器删除，要再用时需要重新填写。",
      actions: [
        { id: "cancel", label: "取消", role: "cancel" },
        { id: "remove", label: "移除", role: "destructive" },
      ],
    });
    if (answer.action !== "remove") return;
    await store(
      {
        ...(webSearch()?.primaryProvider === engine.provider ? { primaryProvider: null } : {}),
        engines: { [engine.provider]: { clearApiKey: true, ...(engine.requiresBaseUrl ? { baseUrl: null } : {}) } },
      },
      `已移除 ${engine.label}`,
    );
  };
  return (
    <FormSheet
      testID="web-search-sheet"
      open
      width={480}
      closeOnBackdropPress
      icon={<EngineIconBadge id={engine.provider} />}
      title={engine.label}
      confirm="保存"
      busy={busy()}
      disabled={!complete() || !changed()}
      onConfirm={() => void save()}
      onClose={close}
      footer={engine.configured || engine.hasApiKey ? <SheetButton testID="web-search-remove" label="移除…" disabled={busy()} onPress={() => void remove()} /> : <KeyPageButton engine={engine.provider} />}
    >
      <View class="gap-3">
        <SheetCard>
          <If when={engine.requiresBaseUrl}>
            <SheetRow label="服务地址">
              <Input
                testID="web-search-endpoint-input"
                accessibilityLabel="服务地址"
                autoFocus
                value={address()}
                onChange={(e) => address.set(e.value)}
                placeholder="https://search.example.com"
                class={SHEET_INPUT}
                style={{ width: 260 }}
              />
            </SheetRow>
          </If>
          <SheetRow
            label={engine.requiresApiKey ? "密钥" : "访问令牌"}
            hint={engine.hasApiKey ? (engine.requiresApiKey ? "密钥已保存" : "访问令牌已保存") : engine.requiresApiKey ? "加密保存在服务器上" : "可以不填"}
          >
            <Input
              testID="web-search-key-input"
              accessibilityLabel={engine.requiresApiKey ? "密钥" : "访问令牌"}
              autoFocus={!engine.requiresBaseUrl}
              masked
              value={key()}
              onChange={(e) => key.set(e.value)}
              placeholder={engine.hasApiKey ? "填入新的即可替换" : ""}
              class={SHEET_INPUT}
              style={{ width: 260 }}
            />
          </SheetRow>
          <If when={engine.configured}>
            <SheetRow label="参与搜索" hint="关掉后保留设置，搜索时跳过它">
              <ToggleSwitch testID="web-search-enabled" accessibilityLabel="参与搜索" checked={enabled()} onChange={(next) => enabled.set(next)} />
            </SheetRow>
          </If>
          <SheetRow label="连接" hint="用现在填的内容搜一次">
            <ConnectionTest testID="web-search-test" subject={`${typedKey()} ${typedAddress()}`} disabled={!complete()} run={() => checkSearchEngine(engine, typed())} />
          </SheetRow>
        </SheetCard>
        <If when={failure().length > 0}>
          <InlineError testID="web-search-save-error" message="没有保存" detail={failure()} />
        </If>
      </View>
    </FormSheet>
  );
}

export function WebSearchSection() {
  cleanup(() => editing.set(null));
  const choose = async (provider: WebProvider | null) => {
    const problem = await saveWebSearch({ primaryProvider: provider });
    if (problem) showToast(`搜索顺序没有保存：${problem}`, { tone: "error" });
  };
  return (
    <View testID="web-search-section" class="gap-4">
      <If when={!webSearch() && webSearchError().length > 0}>
        <InlineError testID="web-search-load-error" message="没有读到联网搜索的设置" detail={webSearchError()} onRetry={() => void loadWebSearch()} />
      </If>
      <If when={!webSearch() && webSearchError().length === 0}>
        <SettingsGroup title="搜索引擎">
          <SkeletonRows inGroup count={6} label="正在读取联网搜索的设置" />
        </SettingsGroup>
      </If>
      <If when={webSearch()}>
        {(config) => (
          <>
            <SettingsGroup title="默认搜索">
              <SettingsRow label="首选引擎" description={routeLine(config())}>
                <PopUpButton
                  testID="web-search-routing"
                  accessibilityLabel="首选引擎"
                  value={searchOrder(config()).length > 0 ? chosenRoute(config()).label : "未配置"}
                  disabled={searchOrder(config()).length === 0}
                  items={() =>
                    routeChoices(config()).map((choice) => ({
                      label: choice.label,
                      checked: chosenRoute(config()).provider === choice.provider,
                      onSelect: () => void choose(choice.provider),
                    }))
                  }
                />
              </SettingsRow>
            </SettingsGroup>
            <SettingsGroup title="搜索引擎">
              <Each of={config().providers} key={(engine) => engine.provider}>
                {(engine) => (
                  <SettingsRow label={engine().label} description={DETAILS[engine().provider]} iconBadge={<EngineIconBadge id={engine().provider} />}>
                    <View class="flex-row items-center gap-2.5">
                      <View class="flex-row items-center gap-1.5">
                        <StatusDot tone={engineStanding(engine()).on ? "running" : "neutral"} size={6} />
                        <Text class="text-[12px] text-muted-foreground">{engineStanding(engine()).label}</Text>
                      </View>
                      <MacButton
                        testID={`web-search-config-${engine().provider}`}
                        label={engine().configured ? "管理…" : "配置…"}
                        accessibilityLabel={`${engine().configured ? "管理" : "配置"} ${engine().label}`}
                        onPress={() => editing.set(engine())}
                      />
                    </View>
                  </SettingsRow>
                )}
              </Each>
            </SettingsGroup>
          </>
        )}
      </If>
      <Each of={editing() ? [editing()!] : []} key={(engine) => engine.provider}>
        {(engine) => <EngineSheet engine={engine()} />}
      </Each>
    </View>
  );
}
