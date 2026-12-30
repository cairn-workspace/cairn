import { LITERAL_TEXT } from "../../ui/literal-text";
import { cleanup, type JSX, keymap, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import {
  PROVIDER_PRESET_GROUP,
  PROVIDER_PRESET_IDS,
  PROVIDER_PRESET_LABELS,
  PROVIDER_PRESET_META,
  type PresetGroup,
  type ProviderApi,
} from "../../../../../packages/shared/src/models/provider-preset-meta";
import { type LocalProbe, type LocalServerKind, localServerRoot, probeLocalModels } from "../../api/cairn-client";
import { savedThisComputer } from "../../api/this-computer";
import { t } from "../../i18n";
import { deviceName } from "../../lib/format";
import { isLoopbackOrigin } from "../../lib/remote-url";
import {
  beginAccountLogin,
  bootstrapData,
  hostConfig,
  type LoginSheetWindow,
  providerSaving,
  saveProviderFromOnboarding,
  selfMachineId,
  SERVER_HOST_ID,
} from "../../store/app-store";
import { AppScroll } from "../../ui/app-scroll";
import { SHEET_INPUT } from "../../ui/fields";
import { BrandMark, SourceMark } from "../../ui/icons";
import { LoadingLine } from "../../ui/loading";
import { MacButton, SegmentedControl } from "../../ui/primitives";
import { SearchField } from "../../ui/search-field";
import { FormSheet, SheetButton } from "../../ui/settings-parts";
import { FILL } from "../../ui/surface-tokens";
import { BatchImportApiKeysBody, createBatchImportState } from "./BatchImportApiKeysPanel";
import { createSubscriptionState, SubscriptionTabBody } from "./ProviderSubscriptionTab";

export type ChoiceId = "subscription" | "api" | "ollama";

const BODY_HEIGHT = 332;

interface ApiPresetOption {
  id: string;
  label: string;
  group: PresetGroup | "custom";
  api: ProviderApi;
  authHeader: boolean;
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
    get label() { return t("providerChoices.oauth.chatgptLabel"); },
    get detail() { return t("providerChoices.oauth.chatgptDetail"); },
  },
  openai: {
    vendor: "codex",
    get label() { return t("providerChoices.oauth.chatgptLabel"); },
    get detail() { return t("providerChoices.oauth.chatgptAltDetail"); },
  },
  xai: {
    vendor: "xai",
    get label() { return t("providerChoices.oauth.xaiLabel"); },
    get detail() { return t("providerChoices.oauth.xaiDetail"); },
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
          authHeader: meta.authHeader,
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
          authHeader: true,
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
    get label() { return t("providerChoices.customCompat"); },
    group: "custom",
    api: "openai-completions",
    authHeader: true,
    baseUrl: "https://api.example.com/v1",
    picks: [],
  },
];

const GROUP_FILTERS: readonly { id: "all" | PresetGroup | "custom"; label: string }[] = [
  { id: "all", get label() { return t("providerChoices.group.all"); } },
  { id: "vendor", get label() { return t("providerChoices.group.vendor"); } },
  { id: "subscription", get label() { return t("providerChoices.group.subscription"); } },
  { id: "gateway", get label() { return t("providerChoices.group.gateway"); } },
  { id: "inference", get label() { return t("providerChoices.group.inference"); } },
  { id: "cloud", get label() { return t("providerChoices.group.cloud"); } },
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
    get displayName() { return t("providerChoices.local.ollamaName"); },
    get start() { return t("providerChoices.local.ollamaStart"); },
    get addModel() { return t("providerChoices.local.ollamaAddModel"); },
  },
  {
    id: "lmstudio",
    label: "LM Studio",
    kind: "openai",
    url: "http://localhost:1234",
    apiKey: "lm-studio",
    providerId: "lm-studio-local",
    get displayName() { return t("providerChoices.local.lmstudioName"); },
    get start() { return t("providerChoices.local.lmstudioStart"); },
    get addModel() { return t("providerChoices.local.lmstudioAddModel"); },
  },
  {
    id: "custom",
    get label() { return t("providerChoices.local.customLabel"); },
    kind: "openai",
    url: "http://localhost:8000",
    apiKey: "local",
    providerId: "local-openai",
    get displayName() { return t("providerChoices.local.customName"); },
    get start() { return t("providerChoices.local.customStart"); },
    get addModel() { return t("providerChoices.local.customAddModel"); },
  },
];

function probeProblem(preset: LocalPreset, address: string, probe: LocalProbe): string {
  switch (probe.status) {
    case "found":
      return "";
    case "empty":
      return preset.addModel;
    case "timeout":
      return t("providerChoices.local.timeout", { address, start: preset.start });
    case "unreachable":
      return t("providerChoices.local.unreachable", { address, start: preset.start });
    case "needsKey":
      return preset.id === "custom" ? t("providerChoices.local.authCustom") : t("providerChoices.local.authPreset");
    case "unexpected":
      return t("providerChoices.local.wrongProtocol", { address, kind: preset.id === "custom" ? t("providerChoices.local.openaiCompat") : preset.label });
    case "badAddress":
      return t("providerChoices.local.badUrl", { url: preset.url });
  }
}

function whereTasksRun(): string | null {
  const others = (bootstrapData()?.machines ?? []).filter((m) => m.id !== selfMachineId()).map(deviceName);
  if (others.length > 0) return t("providerChoices.local.otherMachines", { names: others.slice(0, 2).join("、"), extra: others.length > 2 ? t("providerChoices.local.otherMachinesExtra", { count: others.length }) : "" });
  return hostConfig()?.source === "this-computer" ? null : t("providerChoices.local.serverHost");
}

function ElsewhereNote(props: { address: string }) {
  return (
    <If when={whereTasksRun()}>
      {(where) => (
        <Text testID="local-elsewhere" class="text-[12px] leading-[17px] text-muted-foreground">
          {isLoopbackOrigin(localServerRoot(props.address))
            ? t("providerChoices.local.localhostWarn", { where: where() ?? "", host: savedThisComputer.name })
            : t("providerChoices.local.reachWarn", { where: where() ?? "" })}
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
        <View class="h-[42px] flex-row items-center justify-between gap-3 pt-2.5">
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
  const mode = signal<"single" | "batch">("single");
  const batch = createBatchImportState({ onDone: props.onDone });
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
    const label = chosen.id === "custom" ? customLabel().trim() || t("providerChoices.customFallback") : chosen.label;
    const providerId =
      chosen.id === "custom"
        ? label.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "custom"
        : chosen.id;
    const resolvedApi = chosen.id === "custom" ? customApi() : chosen.api;
    const saved = await saveProviderFromOnboarding({
      providerId,
      label,
      baseUrl: baseUrl().trim() || chosen.baseUrl,
      api: resolvedApi,
      authHeader: chosen.id === "custom" ? resolvedApi !== "anthropic-messages" : chosen.authHeader,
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
      hint={
        mode() === "batch"
          ? batch.footer().hint
          : preset().oauthOnly
            ? t("addProvider.apiOAuthFooterHint")
            : t("addProvider.apiFooterHint")
      }
      onClose={props.onClose}
      primary={mode() === "batch" ? batch.footer().primary : primaryAction()}
    >
      <AppScroll class="flex-1 min-h-0" fadeEdges={12} contentClass="gap-2.5 pr-1">
        <SegmentedControl
          testIDPrefix="provider-api-mode"
          value={mode()}
          options={[
            { id: "single", label: t("providerChoices.apiMode.single") },
            { id: "batch", label: t("providerChoices.apiMode.batch") },
          ]}
          fullWidth
          onChange={(id) => mode.set(id as "single" | "batch")}
        />
        <If when={mode() === "batch"}>
          <BatchImportApiKeysBody state={batch} />
        </If>
        <If when={mode() === "single"}>
          <View class="gap-2.5">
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
          style={{ height: 92, borderCurve: "continuous" }}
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
              placeholder={t("providerChoices.customNamePlaceholder")}
              class={SHEET_INPUT}
            />
            <SegmentedControl
              testIDPrefix="provider-custom-api"
              value={customApi()}
              options={[
                { id: "openai-completions", label: t("providerChoices.local.openaiCompat") },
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
                <Text class="text-[13px] font-medium text-foreground">{oauth().label}</Text>
                <Text class="text-[12px] text-muted-foreground">{oauth().detail}</Text>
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
        <If when={preset().id === "minimax-cn" || preset().id === "minimax"}>
          <Text testID="provider-preset-hint" class="text-[12px] text-muted-foreground">
            {preset().id === "minimax-cn"
              ? t("providerChoices.minimaxCnHint")
              : t("providerChoices.minimaxIntlHint")}
          </Text>
        </If>
        <If when={!preset().oauthOnly}>
          <Input
            {...LITERAL_TEXT} testID="provider-api-key"
            value={key()}
            onChange={(e) => key.set(e.value)}
            masked
            placeholder={`${preset().label} API Key`}
            class={SHEET_INPUT}
          />
          <Input
            {...LITERAL_TEXT} testID="provider-base-url"
            value={baseUrl()}
            onChange={(e) => baseUrl.set(e.value)}
            placeholder={preset().baseUrl}
            class={SHEET_INPUT}
          />
        </If>
          </View>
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
          {...LITERAL_TEXT} testID="provider-local-url"
          accessibilityLabel={t("providerChoices.serverUrlLabel")}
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
            {...LITERAL_TEXT} testID="provider-local-key"
            value={key()}
            onChange={(e) => {
              key.set(e.value);
              forget();
            }}
            onSubmit={() => void detect()}
            masked
            placeholder={t("providerChoices.apiKeyPlaceholder")}
            class={SHEET_INPUT}
          />
        </If>
        <If when={checking()}>
          <LoadingLine testID="local-checking" label={t("providerChoices.probing", { label: preset().label })} />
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
                    {t("providerChoices.foundModels", { count: result().models.length, extra: result().embeddings > 0 ? t("providerChoices.foundEmbeddings", { count: result().embeddings }) : "" })}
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
                <AppScroll fadeEdges={14} style={{ maxHeight: 128 }} contentClass="px-3 py-1.5">
                  <Each of={result().models} key={(name) => name}>
                    {(name) => (
                      <View class="h-7 justify-center border-b-[0.5px] border-hairline/70 last:border-b-0">
                        <Text class="text-[12px] text-foreground" style={{ numberOfLines: 1, textOverflow: "ellipsis-middle" }}>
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
  onClose?: () => void;
  onDone?: (providerId?: string) => void;
}) {
  const tab = signal<ChoiceId>("subscription");
  const done = (providerId?: string) => {
    props.onDone?.(providerId);
  };
  const subState = createSubscriptionState({ window: props.window, onDone: done });
  const tabs = () => [
    { id: "subscription", icon: "user", label: t("addProvider.tab.subscription") },
    { id: "api", icon: "key", label: t("addProvider.tab.api") },
    { id: "ollama", icon: "monitor", label: t("addProvider.tab.local") },
  ];

  return (
    <View testID="provider-choices" class="w-full gap-2.5">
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
  window?: LoginSheetWindow;
  title?: string;
  onClose: () => void;
  onAdded?: (providerId: string) => void;
}) {
  return (
    <FormSheet
      testID="provider-sheet"
      open={props.open}
      width={580}
      closeOnBackdropPress
      ownFooter
      title={props.title ?? t("addProvider.title")}
      onClose={props.onClose}
    >
      <ProviderChoices
        window={props.window ?? "settings"}
        onClose={props.onClose}
        onDone={(providerId) => {
          props.onClose();
          if (providerId) props.onAdded?.(providerId);
        }}
      />
    </FormSheet>
  );
}
