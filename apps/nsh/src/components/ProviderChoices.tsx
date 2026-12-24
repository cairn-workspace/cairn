import { cleanup, type JSX, keymap, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import {
  PROVIDER_PRESET_GROUP,
  PROVIDER_PRESET_IDS,
  PROVIDER_PRESET_LABELS,
  PROVIDER_PRESET_META,
  type PresetGroup,
  type ProviderApi,
} from "../../../../packages/shared/src/records/provider-preset-meta";
import { type LocalProbe, type LocalServerKind, localServerRoot, probeLocalModels } from "../api/cairn-client";
import { savedThisComputer } from "../api/this-computer";
import { t } from "../i18n";
import { deviceName } from "../lib/format";
import { isLoopbackOrigin } from "../lib/remote-url";
import { joinWords } from "../lib/task-standing";
import {
  beginAccountLogin,
  bootstrapData,
  hostConfig,
  type LoginSheetWindow,
  providerSaving,
  saveProviderFromOnboarding,
  selfMachineId,
  SERVER_HOST_ID,
} from "../store/app-store";
import { AppScroll } from "../ui/app-scroll";
import { SHEET_INPUT } from "../ui/fields";
import { BrandMark, SourceMark } from "../ui/icons";
import { LoadingLine } from "../ui/loading";
import { MacButton, SegmentedControl } from "../ui/primitives";
import { SearchField } from "../ui/search-field";
import { FormSheet, SheetButton } from "../ui/settings-parts";
import { FILL } from "../ui/surface-tokens";
import { createSubscriptionState, SubscriptionTabBody } from "./ProviderSubscriptionTab";

export type ChoiceId = "subscription" | "api" | "ollama";

const BODY_HEIGHT = 388;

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

interface LocalPreset {
  id: "ollama" | "lmstudio" | "custom";
  label: string;
  kind: LocalServerKind;
  url: string;
  apiKey: string;
  providerId: string;
  displayName: string;
  start: string;
  addModel: string;
}

const LOCAL_PRESETS: readonly LocalPreset[] = [
  {
    id: "ollama",
    label: "Ollama",
    kind: "ollama",
    url: "http://localhost:11434",
    apiKey: "ollama",
    providerId: "ollama-local",
    displayName: "Ollama 本地模型",
    start: "先打开 Ollama，或在终端运行 ollama serve。",
    addModel: "Ollama 在运行，但还没有下载模型。用 ollama pull 下载一个再探测。",
  },
  {
    id: "lmstudio",
    label: "LM Studio",
    kind: "openai",
    url: "http://localhost:1234",
    apiKey: "lm-studio",
    providerId: "lm-studio-local",
    displayName: "LM Studio 本地模型",
    start: "先在 LM Studio 的开发者页启动本地服务。",
    addModel: "LM Studio 在运行，但还没有下载模型。下载一个再探测。",
  },
  {
    id: "custom",
    label: "自定义",
    kind: "openai",
    url: "http://localhost:8000",
    apiKey: "local",
    providerId: "local-openai",
    displayName: "自定义本地模型",
    start: "确认服务已启动，端口没有写错。",
    addModel: "服务在运行，但没有加载模型。",
  },
];

function probeProblem(preset: LocalPreset, address: string, probe: LocalProbe): string {
  switch (probe.status) {
    case "found":
      return "";
    case "empty":
      return preset.addModel;
    case "timeout":
      return `${address} 没有回应。${preset.start}`;
    case "unreachable":
      return `连不上 ${address}。${preset.start}`;
    case "needsKey":
      return preset.id === "custom" ? "这个服务需要 API Key，填好后再探测。" : "这个服务拒绝了访问，检查它的访问设置。";
    case "unexpected":
      return `${address} 有回应，但不是 ${preset.id === "custom" ? "OpenAI 兼容" : preset.label} 接口。`;
    case "badAddress":
      return `地址写得不对，格式像 ${preset.url}`;
  }
}

function whereTasksRun(): string | null {
  const others = (bootstrapData()?.machines ?? []).filter((m) => m.id !== selfMachineId()).map(deviceName);
  if (others.length > 0) return joinWords("任务会在", others.slice(0, 2).join("、"), others.length > 2 ? `等 ${others.length} 台机器` : "", "上执行");
  return hostConfig()?.source === "this-computer" ? null : "主对话在 Cairn 服务器上执行";
}

function ElsewhereNote(props: { address: string }) {
  return (
    <If when={whereTasksRun()}>
      {(where) => (
        <Text testID="local-elsewhere" class="text-[12px] leading-[17px] text-muted-foreground">
          {isLoopbackOrigin(localServerRoot(props.address))
            ? `${where()}，那里的 localhost 指它自己。${joinWords("要用", savedThisComputer.name, "上的模型，请填它的局域网或 Tailscale 地址。")}`
            : `${where()}，那里也要能访问这个地址。`}
        </Text>
      )}
    </If>
  );
}

function ConfirmShortcut(props: { onConfirm: () => void }) {
  cleanup(keymap.bind({ "mod+enter": props.onConfirm }, { when: "always" }));
  return null;
}

interface FooterAction {
  testID: string;
  label: string;
  busy?: boolean;
  disabled?: boolean;
  onPress: () => void;
}

function ProviderTabFrame(props: {
  hint?: string;
  onClose?: () => void;
  primary?: FooterAction | null;
  children?: JSX.Element;
}) {
  return (
    <View class="w-full">
      <View
        class="overflow-hidden rounded-[12px] border-[0.5px] border-hairline bg-card p-3"
        style={{ height: BODY_HEIGHT, borderCurve: "continuous" }}
      >
        {props.children}
      </View>
      <If when={Boolean(props.onClose || props.primary)}>
        <View class="h-[46px] flex-row items-center justify-between gap-3 pt-4">
          <If when={props.primary}>
            {(action) => (
              <ConfirmShortcut
                onConfirm={() => {
                  const current = action();
                  if (!current.disabled && !current.busy) current.onPress();
                }}
              />
            )}
          </If>
          <View class="min-w-0 flex-1">
            <If when={props.hint}>
              {(hint) => (
                <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                  {hint()}
                </Text>
              )}
            </If>
          </View>
          <View class="shrink-0 flex-row items-center gap-2">
            <If when={Boolean(props.onClose)}>
              <SheetButton
                testID="provider-sheet-close"
                label={t("addProvider.cancel")}
                onPress={() => props.onClose?.()}
              />
            </If>
            <If when={props.primary}>
              {(action) => (
                <SheetButton
                  testID={action().testID}
                  label={action().label}
                  primary
                  keys={["⌘", "↵"]}
                  busy={action().busy}
                  disabled={action().disabled && !action().busy}
                  onPress={() => action().onPress()}
                />
              )}
            </If>
          </View>
        </View>
      </If>
    </View>
  );
}

function ApiKeyTab(props: {
  window: LoginSheetWindow;
  onClose?: () => void;
  onDone: (providerId?: string) => void;
}) {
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
      hostName: t("addProvider.webLogin"),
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
      ...(chosen.picks.length > 0 ? { models: chosen.picks.map((id) => ({ id, name: id })) } : {}),
    });
    if (saved) props.onDone(providerId);
  };

  const primaryAction = (): FooterAction | null =>
    preset().oauthOnly
      ? null
      : {
          testID: "provider-api-save",
          label: t("addProvider.apiSave"),
          busy: providerSaving(),
          disabled: key().trim().length === 0,
          onPress: () => void save(),
        };

  return (
    <ProviderTabFrame
      hint={preset().oauthOnly ? t("addProvider.apiOAuthFooterHint") : t("addProvider.apiFooterHint")}
      onClose={props.onClose}
      primary={primaryAction()}
    >
      <AppScroll class="flex-1 min-h-0" fadeEdges={12} contentClass="gap-2.5 pr-1">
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
          placeholder={t("addProvider.apiSearchPlaceholder")}
        />
        <View
          class="overflow-hidden rounded-[10px] border-[0.5px] border-hairline bg-background/60"
          style={{ height: 110, borderCurve: "continuous" }}
        >
          <AppScroll class="flex-1" fadeEdges={14} contentClass="p-1.5 flex-row flex-wrap gap-1">
            <If when={filtered().length === 0}>
              <Text class="px-2 py-2 text-[12px] text-muted-foreground">{t("addProvider.apiEmptyPresets")}</Text>
            </If>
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
              class="flex-row items-center justify-between gap-3 rounded-[10px] border-[0.5px] border-hairline bg-background px-3 py-2.5"
              style={{ borderCurve: "continuous" }}
            >
              <View class="min-w-0 flex-1 gap-0.5">
                <Text class="text-[12.5px] font-medium text-foreground">{oauth().label}</Text>
                <Text class="text-[11.5px] text-muted-foreground">{oauth().detail}</Text>
              </View>
              <MacButton
                testID="provider-oauth-signin"
                label={t("addProvider.webLogin")}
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
        </If>
      </AppScroll>
    </ProviderTabFrame>
  );
}

function LocalModelsTab(props: {
  onClose?: () => void;
  onDone: (providerId?: string) => void;
}) {
  const presetId = signal<LocalPreset["id"]>("ollama");
  const preset = () => LOCAL_PRESETS.find((p) => p.id === presetId()) ?? LOCAL_PRESETS[0];
  const connected = () => bootstrapData()?.providers?.providers?.find((p) => p.providerId === preset().providerId);
  const savedAddress = () => localServerRoot(connected()?.baseUrl ?? "") ?? preset().url;
  const url = signal(savedAddress());
  const key = signal("");
  const checking = signal(false);
  const probe = signal<LocalProbe | null>(null);
  let asked = 0;

  const forget = () => {
    asked += 1;
    checking.set(false);
    probe.set(null);
  };
  const detect = async () => {
    const mine = ++asked;
    probe.set(null);
    checking.set(true);
    const found = await probeLocalModels(preset().kind, url(), key().trim());
    if (mine !== asked) return;
    probe.set(found);
    checking.set(false);
  };
  const selectPreset = (id: string) => {
    presetId.set(id as LocalPreset["id"]);
    url.set(savedAddress());
    key.set("");
    void detect();
  };
  const found = () => {
    const result = probe();
    return result?.status === "found" ? result : null;
  };
  const connect = async () => {
    const root = localServerRoot(url());
    const result = found();
    if (!root || !result) return;
    const existing = connected()?.id;
    const saved = await saveProviderFromOnboarding(
      {
        providerId: preset().providerId,
        label: preset().displayName,
        baseUrl: `${root}/v1`,
        api: "openai-completions",
        ...(existing && !key().trim() ? {} : { apiKey: key().trim() || preset().apiKey }),
        models: result.models.map((id) => ({ id, name: id })),
      },
      existing,
    );
    if (saved) props.onDone(preset().providerId);
  };
  void detect();

  return (
    <ProviderTabFrame
      hint={t("addProvider.localFooterHint")}
      onClose={props.onClose}
      primary={{
        testID: "provider-local-save",
        label: connected() ? t("addProvider.localUpdate") : t("addProvider.localConnect"),
        busy: providerSaving(),
        disabled: !found(),
        onPress: () => void connect(),
      }}
    >
      <AppScroll class="flex-1 min-h-0" fadeEdges={12} contentClass="gap-2.5 pr-1">
        <SegmentedControl
          testIDPrefix="local-preset"
          value={presetId()}
          options={LOCAL_PRESETS}
          fullWidth
          onChange={selectPreset}
        />
        <Input
          testID="provider-local-url"
          accessibilityLabel="服务地址"
          value={url()}
          onChange={(e) => {
            url.set(e.value);
            forget();
          }}
          onSubmit={() => void detect()}
          placeholder={preset().url}
          class={SHEET_INPUT}
        />
        <If when={presetId() === "custom"}>
          <Input
            testID="provider-local-key"
            value={key()}
            onChange={(e) => {
              key.set(e.value);
              forget();
            }}
            onSubmit={() => void detect()}
            masked
            placeholder="API Key（服务没有设就留空）"
            class={SHEET_INPUT}
          />
        </If>
        <If when={checking()}>
          <LoadingLine testID="local-checking" label={`正在探测 ${preset().label}…`} />
        </If>
        <If when={found()}>
          {(result) => (
            <View class="gap-1.5">
              <View class="flex-row items-center justify-between gap-2">
                <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
                  <If when={presetId() === "ollama"}>
                    <BrandMark vendor="ollama" size={15} />
                  </If>
                  <Text class="min-w-0 flex-1 text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                    {`找到 ${result().models.length} 个模型${result().embeddings > 0 ? `，另有 ${result().embeddings} 个向量模型不能对话，已略过` : ""}`}
                  </Text>
                </View>
                <MacButton
                  testID="provider-local-find"
                  label={t("addProvider.localReprobe")}
                  disabled={checking()}
                  onPress={() => void detect()}
                />
              </View>
              <View
                testID="local-model-list"
                class="overflow-hidden rounded-[10px] border-[0.5px] border-hairline bg-background"
                style={{ borderCurve: "continuous" }}
              >
                <AppScroll fadeEdges={14} style={{ maxHeight: 164 }} contentClass="px-3 py-1.5">
                  <Each of={result().models} key={(name) => name}>
                    {(name) => (
                      <View class="h-7 justify-center border-b-[0.5px] border-hairline/70 last:border-b-0">
                        <Text class="text-[12.5px] text-foreground" style={{ numberOfLines: 1, textOverflow: "ellipsis-middle" }}>
                          {name()}
                        </Text>
                      </View>
                    )}
                  </Each>
                </AppScroll>
              </View>
            </View>
          )}
        </If>
        <If when={found() ? null : probe()}>
          {(result) => (
            <View
              class="flex-row items-center justify-between gap-3 rounded-[10px] border-[0.5px] border-hairline bg-background px-3 py-2.5"
              style={{ borderCurve: "continuous" }}
            >
              <Text testID="local-problem" class="min-w-0 flex-1 text-[12px] leading-[17px] text-muted-foreground">
                {probeProblem(preset(), url().trim(), result())}
              </Text>
              <MacButton
                testID="provider-local-find"
                label={t("addProvider.localReprobe")}
                disabled={checking()}
                onPress={() => void detect()}
              />
            </View>
          )}
        </If>
        <If when={!checking() && !probe()}>
          <View class="flex-row justify-end">
            <MacButton
              testID="provider-local-find"
              label={t("addProvider.localReprobe")}
              disabled={checking()}
              onPress={() => void detect()}
            />
          </View>
        </If>
        <ElsewhereNote address={url()} />
      </AppScroll>
    </ProviderTabFrame>
  );
}

export function ProviderChoices(props: {
  window: LoginSheetWindow;
  initialTab?: ChoiceId;
  focusDetected?: boolean;
  onClose?: () => void;
  onDone?: (providerId?: string) => void;
}) {
  const tab = signal<ChoiceId>(props.initialTab ?? "subscription");
  const done = (providerId?: string) => {
    props.onDone?.(providerId);
  };
  const subState = createSubscriptionState({ window: props.window, onDone: done });
  const detectedBadge = () => {
    const count = subState.partitioned().detected.length;
    return count > 0 ? String(count) : undefined;
  };
  const tabs = () => [
    { id: "subscription", icon: "user", label: t("addProvider.tab.subscription"), badge: detectedBadge() },
    { id: "api", icon: "key", label: t("addProvider.tab.api") },
    { id: "ollama", icon: "monitor", label: t("addProvider.tab.local") },
  ];

  return (
    <View testID="provider-choices" class="w-full gap-3">
      <SegmentedControl
        testIDPrefix="provider-choice"
        value={tab()}
        options={tabs()}
        fullWidth
        onChange={(id) => tab.set(id as ChoiceId)}
      />
      <If when={tab() === "subscription"}>
        <ProviderTabFrame
          hint={subState.footer().hint}
          onClose={props.onClose}
          primary={subState.footer().primary}
        >
          <SubscriptionTabBody state={subState} />
        </ProviderTabFrame>
      </If>
      <If when={tab() === "api"}>
        <ApiKeyTab window={props.window} onClose={props.onClose} onDone={done} />
      </If>
      <If when={tab() === "ollama"}>
        <LocalModelsTab onClose={props.onClose} onDone={done} />
      </If>
    </View>
  );
}

export function AddProviderSheet(props: {
  open: boolean;
  initialTab?: ChoiceId;
  focusDetected?: boolean;
  onClose: () => void;
  onAdded: (providerId: string) => void;
}) {
  return (
    <FormSheet
      testID="provider-sheet"
      open={props.open}
      width={580}
      closeOnBackdropPress
      ownFooter
      title={t("addProvider.title")}
      onClose={props.onClose}
    >
      <ProviderChoices
        window="settings"
        initialTab={props.initialTab ?? (props.focusDetected ? "subscription" : "subscription")}
        focusDetected={props.focusDetected}
        onClose={props.onClose}
        onDone={(providerId) => {
          props.onClose();
          if (providerId) props.onAdded(providerId);
        }}
      />
    </FormSheet>
  );
}
