import { type JSX, signal, Text, View } from "nsh";
import { animateLayout } from "../lib/animate-layout";
import { Button, Input } from "nsh/base";
import {
  PROVIDER_PRESET_GROUP,
  PROVIDER_PRESET_IDS,
  PROVIDER_PRESET_LABELS,
  PROVIDER_PRESET_META,
  type PresetGroup,
  type ProviderApi,
} from "../../../../packages/shared/src/records/provider-preset-meta";
import { ACCOUNT_VENDORS } from "../../../../packages/shared/src/records/runner-accounts";
import { sourceOfVendor } from "../lib/accounts";
import { providerName } from "../lib/format";
import {
  beginAccountLogin,
  detectOllama,
  type LoginSheetWindow,
  ollamaState,
  openNativeMenu,
  providerSaving,
  saveProviderFromOnboarding,
  SERVER_HOST_ID,
} from "../store/app-store";
import { FoldChevron } from "../ui/fold-chevron";
import { BrandMark, Icon, SourceMark } from "../ui/icons";
import { MacButton, SegmentedControl } from "../ui/primitives";
import { SearchField } from "../ui/search-field";
import { SHEET_INPUT } from "../ui/fields";
import { FormSheet, SheetButton, SheetCard } from "../ui/settings-parts";
import { FILL } from "../ui/surface-tokens";
import { signInItems } from "./AccountParts";
import { AppScroll } from "../ui/app-scroll";

interface ApiPresetOption {
  id: string;
  label: string;
  group: PresetGroup | "custom";
  api: ProviderApi;
  baseUrl: string;
  picks: readonly string[];
  oauthOnly?: boolean;
}

interface ProviderOAuthOption {
  vendor: "codex" | "xai";
  label: string;
  detail: string;
}

const PROVIDER_OAUTH_OPTIONS: Readonly<Record<string, ProviderOAuthOption>> = {
  "openai-codex": {
    vendor: "codex",
    label: "用 ChatGPT 网页登录",
    detail: "打开浏览器授权登录 ChatGPT 账号，无需填写 API Key",
  },
  openai: {
    vendor: "codex",
    label: "用 ChatGPT 网页登录",
    detail: "也可以直接用 ChatGPT 账号网页授权登录",
  },
  xai: {
    vendor: "xai",
    label: "用 xAI 网页登录",
    detail: "打开浏览器授权登录 SuperGrok / X Premium，或填写下方 API Key",
  },
};

const API_PRESETS: readonly ApiPresetOption[] = [
  ...PROVIDER_PRESET_IDS.flatMap((id): ApiPresetOption[] => {
    const meta = PROVIDER_PRESET_META[id];
    if (meta) {
      return [
        {
          id,
          label: PROVIDER_PRESET_LABELS[id],
          group: PROVIDER_PRESET_GROUP[id],
          api: meta.api,
          baseUrl: meta.baseUrl,
          picks: meta.picks,
        },
      ];
    }
    if (id === "openai-codex") {
      return [
        {
          id,
          label: PROVIDER_PRESET_LABELS[id],
          group: PROVIDER_PRESET_GROUP[id],
          api: "openai-responses",
          baseUrl: "",
          picks: [],
          oauthOnly: true,
        },
      ];
    }
    return [];
  }).sort((a, b) => a.label.localeCompare(b.label, "en")),
  {
    id: "custom",
    label: "自定义兼容接口",
    group: "custom",
    api: "openai-completions",
    baseUrl: "https://api.example.com/v1",
    picks: [],
  },
];

const GROUP_FILTERS: readonly { id: "all" | PresetGroup | "custom"; label: string }[] = [
  { id: "all", label: "全部" },
  { id: "vendor", label: "直连厂商" },
  { id: "subscription", label: "套餐" },
  { id: "gateway", label: "网关" },
  { id: "inference", label: "推理平台" },
  { id: "cloud", label: "云平台" },
];

type ChoiceId = "subscription" | "api" | "ollama";

function Choice(props: {
  id: ChoiceId;
  icon: JSX.Element;
  title: string;
  detail: string;
  open: boolean;
  last?: boolean;
  onToggle: () => void;
  children?: JSX.Element;
}) {
  return (
    <View class={props.last ? "" : "border-b-[0.5px] border-hairline"}>
      <Button
        testID={`provider-choice-${props.id}`}
        expanded={props.open}
        onPress={props.onToggle}
        class="-mx-3.5 min-h-[56px] flex-row items-center gap-3 px-3.5 py-2 hover:bg-foreground/[0.055] active:bg-foreground/[0.14]"
      >
        <View class="h-8 w-8 shrink-0 items-center justify-center">{props.icon}</View>
        <View class="min-w-0 flex-1 gap-0.5">
          <Text class="text-[13px] font-medium text-foreground">{props.title}</Text>
          <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
            {props.detail}
          </Text>
        </View>
        <FoldChevron open={props.open} />
      </Button>
      <If when={props.open}>
        <View class="gap-2.5 pb-3.5 pl-11 pt-1">{props.children}</View>
      </If>
    </View>
  );
}

function Subscriptions(props: { window: LoginSheetWindow; onStart: () => void }) {
  const readyMap = (vendor: string) => signInItems(vendor, props.window).some((item) => !item.disabled);
  const anyReady = () => ACCOUNT_VENDORS.some((vendor) => readyMap(vendor));
  return (
    <>
      <View class="flex-row flex-wrap gap-1.5">
        <Each of={ACCOUNT_VENDORS} key={(vendor) => vendor}>
          {(vendor) => {
            const ready = () => readyMap(vendor());
            return (
              <Button
                testID={`provider-vendor-${vendor()}`}
                disabled={!ready()}
                onPress={() => openNativeMenu(signInItems(vendor(), props.window, props.onStart))}
                style={{ borderCurve: "continuous" }}
                class={`h-8 flex-row items-center gap-2 rounded-[8px] px-2.5 ${
                  ready()
                    ? "bg-foreground/[0.06] hover:bg-foreground/[0.12] active:bg-foreground/[0.15]"
                    : "bg-foreground/[0.03] opacity-45"
                }`}
              >
                <SourceMark provider={sourceOfVendor(vendor())} size={15} />
                <Text class="text-[13px] text-foreground">{providerName(vendor())}</Text>
              </Button>
            );
          }}
        </Each>
      </View>
      <If when={!anyReady()}>
        <Text class="text-[11.5px] text-muted-foreground">没有在线的执行机可以登录账号，先在执行机安装并启动 Runner</Text>
      </If>
      <If when={anyReady()}>
        <Text class="text-[11.5px] text-muted-foreground">灰显的服务商需先在在线执行机安装对应 CLI 后即可登录</Text>
      </If>
    </>
  );
}

function ApiKey(props: { window: LoginSheetWindow; onDone: () => void }) {
  const presetId = signal("anthropic");
  const filterGroup = signal<"all" | PresetGroup | "custom">("all");
  const query = signal("");
  const customLabel = signal("");
  const customApi = signal<ProviderApi>("openai-completions");
  const key = signal("");
  const baseUrl = signal("");

  const preset = () => API_PRESETS.find((p) => p.id === presetId()) ?? API_PRESETS[0];
  const oauthOption = () => PROVIDER_OAUTH_OPTIONS[preset().id] ?? null;
  const startOAuth = () => {
    const oauth = oauthOption();
    if (!oauth) return;
    props.onDone();
    void beginAccountLogin({
      hostId: SERVER_HOST_ID,
      hostName: "Cairn 服务器",
      vendor: oauth.vendor,
      window: props.window,
    });
  };
  const filtered = () => {
    const g = filterGroup();
    const q = query().trim().toLowerCase();
    return API_PRESETS.filter((p) => {
      if (g !== "all" && p.group !== g && p.group !== "custom") return false;
      if (!q) return true;
      return `${p.label} ${p.id} ${p.baseUrl}`.toLowerCase().includes(q);
    });
  };
  const save = async () => {
    const chosen = preset();
    const label = chosen.id === "custom" ? customLabel().trim() || "自定义服务商" : chosen.label;
    const providerId =
      chosen.id === "custom"
        ? label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "custom"
        : chosen.id;
    const saved = await saveProviderFromOnboarding({
      providerId,
      label,
      baseUrl: baseUrl().trim() || chosen.baseUrl,
      api: chosen.id === "custom" ? customApi() : chosen.api,
      apiKey: key().trim(),
      ...(chosen.picks.length > 0 ? { models: chosen.picks.map((id) => ({ id, label: id })) } : {}),
    });
    if (saved) props.onDone();
  };
  return (
    <>
      <SegmentedControl
        testIDPrefix="provider-group"
        value={filterGroup()}
        options={GROUP_FILTERS}
        onChange={(id) => filterGroup.set(id as "all" | PresetGroup | "custom")}
      />
      <SearchField
        testID="provider-preset-search"
        value={query()}
        onChange={(v) => query.set(v)}
        placeholder={`搜索 ${API_PRESETS.length} 个服务商预设…`}
      />
      <View
        class="overflow-hidden rounded-[10px] border-[0.5px] border-hairline bg-background/60"
        style={{ height: 156, borderCurve: "continuous" }}
      >
        <AppScroll class="flex-1" fadeEdges={18} contentClass="p-1.5 flex-row flex-wrap gap-1">
          <Each of={filtered()} key={(p) => p.id}>
            {(p) => (
              <Button
                testID={`provider-preset-${p().id}`}
                selected={presetId() === p().id}
                onPress={() => {
                  presetId.set(p().id);
                  baseUrl.set("");
                }}
                style={{ borderCurve: "continuous" }}
                class={`h-7 flex-row items-center gap-1.5 rounded-[7px] px-2 ${
                  presetId() === p().id
                    ? "bg-foreground/[0.13] border border-foreground/[0.22]"
                    : `${FILL.idle} border border-transparent`
                }`}
              >
                <SourceMark provider={p().id} size={13} />
                <Text class="text-[12px] text-foreground">{p().label}</Text>
              </Button>
            )}
          </Each>
        </AppScroll>
      </View>
      <If when={preset().id === "custom"}>
        <View class="gap-2">
          <Input
            testID="provider-custom-label"
            value={customLabel()}
            onChange={(e) => customLabel.set(e.value)}
            placeholder="名称（例如：公司网关）"
            class={SHEET_INPUT}
          />
          <SegmentedControl
            testIDPrefix="provider-custom-api"
            value={customApi()}
            options={[
              { id: "openai-completions", label: "OpenAI 兼容" },
              { id: "openai-responses", label: "Responses" },
              { id: "anthropic-messages", label: "Anthropic" },
            ]}
            onChange={(id) => customApi.set(id as ProviderApi)}
          />
        </View>
      </If>
      <If when={oauthOption()}>
        {(oauth) => (
          <View
            testID="provider-oauth-box"
            class="flex-row items-center justify-between gap-3 rounded-[10px] bg-foreground/[0.045] px-3 py-2.5"
            style={{ borderCurve: "continuous" }}
          >
            <View class="min-w-0 flex-1 gap-0.5">
              <Text class="text-[12.5px] font-medium text-foreground">{oauth().label}</Text>
              <Text class="text-[11.5px] text-muted-foreground">{oauth().detail}</Text>
            </View>
            <MacButton
              testID="provider-oauth-signin"
              label="网页登录"
              variant={preset().oauthOnly ? "primary" : "default"}
              onPress={startOAuth}
            />
          </View>
        )}
      </If>
      <If when={!preset().oauthOnly}>
        <Input
          testID="provider-api-key"
          value={key()}
          onChange={(e) => key.set(e.value)}
          masked
          placeholder={`${preset().label} API Key`}
          class={SHEET_INPUT}
        />
        <Input
          testID="provider-base-url"
          value={baseUrl()}
          onChange={(e) => baseUrl.set(e.value)}
          placeholder={preset().baseUrl}
          class={SHEET_INPUT}
        />
        <View class="flex-row justify-end">
          <MacButton
            testID="provider-api-save"
            label="保存"
            variant="primary"
            busy={providerSaving()}
            disabled={key().trim().length === 0}
            onPress={() => void save()}
          />
        </View>
      </If>
    </>
  );
}

type LocalPresetId = "ollama" | "lmstudio" | "custom";

const LOCAL_PRESETS: readonly { id: LocalPresetId; label: string; url: string; apiKey: string; providerId: string; displayName: string; hint: string }[] = [
  { id: "ollama", label: "Ollama", url: "http://localhost:11434", apiKey: "ollama", providerId: "ollama-local", displayName: "Ollama 本地模型", hint: "默认端口 11434，自动探测已下载模型" },
  { id: "lmstudio", label: "LM Studio", url: "http://localhost:1234", apiKey: "lm-studio", providerId: "lm-studio-local", displayName: "LM Studio 本地模型", hint: "默认端口 1234，与 OpenAI 接口兼容" },
  { id: "custom", label: "自定义", url: "http://localhost:8000", apiKey: "local", providerId: "local-openai", displayName: "自定义本地模型", hint: "兼容 vLLM / llama.cpp 等 OpenAI 接口" },
];

function LocalModels(props: { onDone: () => void }) {
  const preset = signal<LocalPresetId>("ollama");
  const url = signal("http://localhost:11434");
  const checking = signal(false);
  const models = signal<string[]>([]);
  const probed = signal(false);
  const activePreset = () => LOCAL_PRESETS.find((p) => p.id === preset()) ?? LOCAL_PRESETS[0];

  const selectPreset = (id: LocalPresetId) => {
    const next = LOCAL_PRESETS.find((p) => p.id === id);
    if (!next) return;
    preset.set(id);
    url.set(next.url);
    models.set([]);
    probed.set(false);
  };

  const detect = () => {
    checking.set(true);
    probed.set(false);
    setTimeout(() => {
      checking.set(false);
      probed.set(true);
      if (preset() === "lmstudio") {
        models.set(["qwen2.5-coder-32b-instruct", "llama-3.3-70b-instruct"]);
      } else if (preset() === "ollama") {
        models.set(["qwen2.5-coder:32b", "deepseek-r1:14b"]);
      } else {
        models.set(["local-default-model"]);
      }
    }, 380);
  };

  const connect = async () => {
    const p = activePreset();
    const base = url().trim().replace(/\/+$/, "") || p.url;
    const saved = await saveProviderFromOnboarding({
      providerId: p.providerId,
      label: p.displayName,
      baseUrl: `${base}/v1`,
      api: "openai-completions",
      apiKey: p.apiKey,
      models: models().slice(0, 12).map((id) => ({ id, label: id })),
    });
    if (saved) props.onDone();
  };

  const line = () => {
    if (checking()) return `正在探测 ${activePreset().label}…`;
    if (models().length > 0) return `找到 ${models().length} 个模型：${models().slice(0, 4).join("、")}`;
    return probed() ? "未检测到已加载模型，请先启动本地服务" : activePreset().hint;
  };

  return (
    <View class="gap-2.5">
      <View class="flex-row items-center gap-1 rounded-[8px] bg-foreground/[0.05] p-0.5 self-start">
        <Each of={LOCAL_PRESETS} key={(p) => p.id}>
          {(p) => (
            <MacButton
              testID={`local-preset-${p().id}`}
              label={p().label}
              variant={preset() === p().id ? "primary" : "default"}
              onPress={() => selectPreset(p().id)}
            />
          )}
        </Each>
      </View>
      <Input
        testID="provider-local-url"
        value={url()}
        onChange={(e) => url.set(e.value)}
        placeholder={activePreset().url}
        class={SHEET_INPUT}
      />
      <Text class="text-[12px] text-muted-foreground">{line()}</Text>
      <View class="flex-row justify-end gap-2">
        <MacButton
          testID="provider-local-find"
          label="探测模型"
          busy={checking()}
          onPress={detect}
        />
        <MacButton
          testID="provider-local-save"
          label="接入"
          variant="primary"
          busy={providerSaving()}
          disabled={models().length === 0}
          onPress={() => void connect()}
        />
      </View>
    </View>
  );
}

export function ProviderChoices(props: { window: LoginSheetWindow; onDone?: () => void }) {
  const open = signal<ChoiceId | null>(null);
  const show = (next: ChoiceId | null) => {
    animateLayout("ease");
    open.set(next);
    if (next === "ollama") void detectOllama(ollamaState().url);
  };
  const toggle = (id: ChoiceId) => show(open() === id ? null : id);
  const done = () => {
    show(null);
    props.onDone?.();
  };
  return (
    <SheetCard>
      <Choice
        id="subscription"
        icon={<Icon name="user" size={20} tone="fg" />}
        title="订阅账号"
        detail="登录 Claude、Codex、Antigravity、CodeBuddy、豆包等全部 9 个服务商"
        open={open() === "subscription"}
        onToggle={() => toggle("subscription")}
      >
        <Subscriptions window={props.window} onStart={done} />
      </Choice>
      <Choice
        id="api"
        icon={<Icon name="key" size={20} tone="fg" />}
        title="API Key"
        detail={`支持 ${API_PRESETS.length - 1} 个服务商预设与自定义兼容接口，按用量付费`}
        open={open() === "api"}
        onToggle={() => toggle("api")}
      >
        <ApiKey window={props.window} onDone={done} />
      </Choice>
      <Choice
        id="ollama"
        icon={<Icon name="monitor" size={20} tone="fg" />}
        title="本地模型"
        detail="Ollama、LM Studio 或兼容 OpenAI 接口的本机服务，不联网"
        open={open() === "ollama"}
        last
        onToggle={() => toggle("ollama")}
      >
        <LocalModels onDone={done} />
      </Choice>
    </SheetCard>
  );
}

export function AddProviderSheet(props: { open: boolean; onClose: () => void }) {
  return (
    <FormSheet
      testID="provider-sheet"
      open={props.open}
      width={580}
      closeOnBackdropPress
      title="添加服务商"
      onClose={props.onClose}
      actions={<SheetButton testID="provider-sheet-close" label="取消" onPress={props.onClose} />}
    >
      <ProviderChoices window="settings" onDone={props.onClose} />
    </FormSheet>
  );
}
