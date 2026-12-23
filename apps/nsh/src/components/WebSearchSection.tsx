import { colorScheme, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import { showToast } from "../lib/toast";
import { Icon, Mark } from "../ui/icons";
import { SEARCH_ENGINE_MARKS } from "../ui/search-engine-marks";
import { hasNativeControls, NativeArrowPopover } from "../ui/native-controls";
import { PopUpButton, MacButton, SettingsGroup, SettingsRow, StatusDot } from "../ui/primitives";
import { SHEET_INPUT } from "../ui/fields";
import { FloatingSurface } from "../ui/floating-primitives";
import { FormSheet, SheetButton, SheetCard, SheetRow } from "../ui/settings-parts";

interface SearchEngineDef {
  id: string;
  name: string;
  detail: string;
  placeholder: string;
  needsEndpoint?: boolean;
  defaultEndpoint?: string;
}

const SEARCH_ENGINES: readonly SearchEngineDef[] = [
  {
    id: "tavily",
    name: "Tavily",
    detail: "专为 Agent 优化的摘要与正文搜索",
    placeholder: "tvly-...",
  },
  {
    id: "brave",
    name: "Brave Search",
    detail: "独立索引，低延迟网页与新闻搜索",
    placeholder: "BSA...",
  },
  {
    id: "exa",
    name: "Exa",
    detail: "语义与神经搜索，适合技术调研",
    placeholder: "exa-...",
  },
  {
    id: "perplexity",
    name: "Perplexity Search",
    detail: "实时问答检索接口",
    placeholder: "pplx-...",
  },
  {
    id: "serper",
    name: "Serper",
    detail: "Google 搜索结果 JSON 接口",
    placeholder: "输入 Serper API key",
  },
  {
    id: "firecrawl",
    name: "Firecrawl",
    detail: "搜索并直接返回干净 Markdown",
    placeholder: "fc-...",
  },
  {
    id: "bocha",
    name: "Bocha",
    detail: "中文网页与百科检索友好",
    placeholder: "sk-...",
  },
  {
    id: "jina",
    name: "Jina Search",
    detail: "轻量网页检索与正文提取",
    placeholder: "jina_...",
  },
  {
    id: "searxng",
    name: "SearXNG",
    detail: "自托管元搜索引擎（免 API key）",
    placeholder: "可选 Bearer token",
    needsEndpoint: true,
    defaultEndpoint: "https://search.example.com",
  },
];

const ROUTING_OPTIONS = [
  { value: "auto", label: "自动按可用引擎路由" },
  { value: "tavily", label: "优先 Tavily" },
  { value: "brave", label: "优先 Brave Search" },
  { value: "exa", label: "优先 Exa" },
  { value: "searxng", label: "优先 SearXNG" },
] as const;

const routingMode = signal<string>("auto");
const configuredKeys = signal<Record<string, { key: string; endpoint?: string }>>({
  exa: { key: "exa-demo-configured" },
});
const editingEngine = signal<SearchEngineDef | null>(null);
const draftKey = signal("");
const draftEndpoint = signal("");
const testing = signal(false);
const popoverResult = signal<{ ok: boolean; title: string; detail: string } | null>(null);
const popoverNonce = signal(0);

function openEngineSheet(engine: SearchEngineDef) {
  const existing = configuredKeys()[engine.id];
  draftKey.set(existing?.key ?? "");
  draftEndpoint.set(existing?.endpoint ?? engine.defaultEndpoint ?? "");
  popoverResult.set(null);
  testing.set(false);
  editingEngine.set(engine);
}

function runConnectionTest() {
  const engine = editingEngine();
  if (!engine || testing()) return;
  if (!engine.needsEndpoint && !draftKey().trim()) {
    popoverResult.set({
      ok: false,
      title: "缺少 API key",
      detail: "请先在上方填入密钥，再重新测试连接。",
    });
    popoverNonce.update((n) => n + 1);
    return;
  }
  testing.set(true);
  popoverResult.set(null);
  setTimeout(() => {
    testing.set(false);
    popoverResult.set({
      ok: true,
      title: `${engine.name} 连接正常`,
      detail: "延迟 148 ms · 鉴权格式校验通过（后端见 #6440）",
    });
    popoverNonce.update((n) => n + 1);
  }, 420);
}

function saveEngine() {
  const engine = editingEngine();
  if (!engine) return;
  const k = draftKey().trim();
  const ep = draftEndpoint().trim();
  configuredKeys.update((prev) => {
    const next = { ...prev };
    if (!k && (!engine.needsEndpoint || !ep)) delete next[engine.id];
    else next[engine.id] = { key: k, ...(ep ? { endpoint: ep } : {}) };
    return next;
  });
  popoverResult.set(null);
  showToast(`已保存 ${engine.name} 配置（原型状态，后端见 #6440）`);
  editingEngine.set(null);
}

function EngineIconBadge(props: { id: string }) {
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

export function WebSearchSection() {
  const activeRouteLabel = () =>
    ROUTING_OPTIONS.find((o) => o.value === routingMode())?.label ?? ROUTING_OPTIONS[0].label;

  return (
    <View testID="web-search-section" class="gap-4">
      <SettingsGroup title="默认路由">
        <SettingsRow
          label="搜索路由"
          description="免配 MCP，所有模型直接调用已配置的搜索引擎；失败时自动回退下一家。"
        >
          <PopUpButton
            testID="web-search-routing"
            accessibilityLabel="搜索路由"
            look="field"
            value={activeRouteLabel()}
            items={() =>
              ROUTING_OPTIONS.map((o) => ({
                label: o.label,
                checked: routingMode() === o.value,
                onSelect: () => routingMode.set(o.value),
              }))
            }
          />
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup title="搜索引擎">
        <Each of={SEARCH_ENGINES} key={(e) => e.id}>
          {(engine) => {
            const ready = () => Boolean(configuredKeys()[engine().id]);
            return (
              <SettingsRow
                label={engine().name}
                description={engine().detail}
                iconBadge={<EngineIconBadge id={engine().id} />}
              >
                <View class="flex-row items-center gap-2.5">
                  <View class="flex-row items-center gap-1.5">
                    <StatusDot tone={ready() ? "running" : "neutral"} size={6} />
                    <Text class="text-[12px] text-muted-foreground">
                      {ready() ? "已配置" : "未配置"}
                    </Text>
                  </View>
                  <MacButton
                    testID={`web-search-config-${engine().id}`}
                    label="配置"
                    onPress={() => openEngineSheet(engine())}
                  />
                </View>
              </SettingsRow>
            );
          }}
        </Each>
      </SettingsGroup>

      <FormSheet
        testID="web-search-key-sheet"
        open={editingEngine() !== null}
        width={480}
        closeOnBackdropPress
        title={editingEngine() ? `配置 ${editingEngine()!.name}` : "配置搜索引擎"}
        onClose={() => {
          popoverResult.set(null);
          editingEngine.set(null);
        }}
        actions={
          <>
            <SheetButton
              testID="web-search-cancel"
              label="取消"
              onPress={() => {
                popoverResult.set(null);
                editingEngine.set(null);
              }}
            />
            <SheetButton testID="web-search-save" label="保存" primary onPress={saveEngine} />
          </>
        }
      >
        <If when={editingEngine()}>
          {(engine) => (
            <SheetCard>
              <If when={Boolean(engine().needsEndpoint)}>
                <SheetRow label="服务地址">
                  <Input
                    testID="web-search-endpoint-input"
                    value={draftEndpoint()}
                    onChange={(e) => draftEndpoint.set(e.value)}
                    placeholder={engine().defaultEndpoint ?? "https://"}
                    class={SHEET_INPUT}
                  />
                </SheetRow>
              </If>
              <SheetRow label="API key">
                <Input
                  testID="web-search-key-input"
                  masked
                  value={draftKey()}
                  onChange={(e) => {
                    draftKey.set(e.value);
                    popoverResult.set(null);
                  }}
                  placeholder={engine().placeholder}
                  class={SHEET_INPUT}
                />
              </SheetRow>
              <SheetRow label="连接测试">
                <View class="flex-row items-center justify-between gap-2">
                  <Text class="flex-1 text-[12px] text-muted-foreground">
                    保存后加密存入服务端密钥库
                  </Text>
                  <View style={{ position: "relative" }}>
                    <MacButton
                      testID="web-search-test-btn"
                      label={testing() ? "测试中…" : "测试连接"}
                      busy={testing()}
                      onPress={runConnectionTest}
                    />
                    <If when={hasNativeControls}>
                      <NativeArrowPopover
                        open={popoverResult() !== null}
                        ok={popoverResult()?.ok ?? true}
                        title={popoverResult()?.title ?? ""}
                        detail={popoverResult()?.detail ?? ""}
                        nonce={popoverNonce()}
                        style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, pointerEvents: "none" }}
                      />
                    </If>
                    <If when={!hasNativeControls && popoverResult() !== null}>
                      <FloatingSurface
                        preset="popover"
                        testID="web-search-test-popover"
                        width={292}
                        style={{ position: "absolute", top: 34, right: 0, zIndex: 60 }}
                        class="flex-row items-start gap-2.5 px-3.5 py-2.5"
                      >
                        <Icon
                          name={popoverResult()!.ok ? "check-circle" : "alert-circle"}
                          size={16}
                          tone={popoverResult()!.ok ? "running" : "waiting"}
                        />
                        <View class="flex-1 min-w-0 gap-0.5">
                          <Text class="text-[13px] font-semibold text-foreground">{popoverResult()!.title}</Text>
                          <Text class="text-[12px] leading-[17px] text-muted-foreground">{popoverResult()!.detail}</Text>
                        </View>
                      </FloatingSurface>
                    </If>
                  </View>
                </View>
              </SheetRow>
            </SheetCard>
          )}
        </If>
      </FormSheet>
    </View>
  );
}
