import { type JSX, LayoutAnimation, signal, Text, View } from "nsh";
import { Button, Dialog, Input } from "nsh/base";
import { ACCOUNT_VENDORS } from "../../../../packages/shared/src/records/runner-accounts";
import { sourceOfVendor } from "../lib/accounts";
import { providerName } from "../lib/format";
import {
  detectOllama,
  type LoginSheetWindow,
  ollamaState,
  openNativeMenu,
  providerSaving,
  saveProviderFromOnboarding,
} from "../store/app-store";
import { BrandMark, Icon, SourceMark } from "../ui/icons";
import { MacButton } from "../ui/primitives";
import { FILL } from "../ui/surface-tokens";
import { SHEET_CLASS, SHEET_FRAME, SHEET_INPUT, SheetCard } from "../ui/settings-parts";
import { signInItems } from "./AccountParts";

const API_PRESETS = [
  { id: "anthropic", label: "Anthropic", api: "anthropic-messages" as const, baseUrl: "https://api.anthropic.com" },
  { id: "openai", label: "OpenAI", api: "openai-responses" as const, baseUrl: "https://api.openai.com/v1" },
  { id: "openrouter", label: "OpenRouter", api: "openai-completions" as const, baseUrl: "https://openrouter.ai/api/v1" },
  { id: "deepseek", label: "DeepSeek", api: "openai-completions" as const, baseUrl: "https://api.deepseek.com/v1" },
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
        class="-mx-3.5 min-h-[56px] flex-row items-center gap-3 px-3.5 py-2 hover:bg-foreground/[0.045] active:bg-foreground/[0.08]"
      >
        <View class="h-8 w-8 shrink-0 items-center justify-center">{props.icon}</View>
        <View class="min-w-0 flex-1 gap-0.5">
          <Text class="text-[13px] font-medium text-foreground">{props.title}</Text>
          <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
            {props.detail}
          </Text>
        </View>
        <Icon name={props.open ? "chevron-down" : "chevron-right"} size={13} tone="muted" />
      </Button>
      <If when={props.open}>
        <View class="gap-2.5 pb-3.5 pl-11 pt-1">{props.children}</View>
      </If>
    </View>
  );
}

function Subscriptions(props: { window: LoginSheetWindow; onStart: () => void }) {
  const offered = () =>
    ACCOUNT_VENDORS.filter((vendor) => signInItems(vendor, props.window).some((item) => !item.disabled));
  return (
    <>
      <If when={offered().length === 0}>
        <Text class="text-[12px] text-muted-foreground">没有在线的执行机可以登录账号</Text>
      </If>
      <View class="flex-row flex-wrap gap-1.5">
        <Each of={offered()} key={(vendor) => vendor}>
          {(vendor) => (
            <Button
              testID={`provider-vendor-${vendor()}`}
              onPress={() => openNativeMenu(signInItems(vendor(), props.window, props.onStart))}
              style={{ borderCurve: "continuous" }}
              class="h-8 flex-row items-center gap-2 rounded-[8px] bg-foreground/[0.06] px-2.5 hover:bg-foreground/[0.1] active:bg-foreground/[0.15]"
            >
              <SourceMark provider={sourceOfVendor(vendor())} size={15} />
              <Text class="text-[13px] text-foreground">{providerName(vendor())}</Text>
            </Button>
          )}
        </Each>
      </View>
    </>
  );
}

function ApiKey(props: { onDone: () => void }) {
  const presetId = signal("anthropic");
  const key = signal("");
  const baseUrl = signal("");
  const preset = () => API_PRESETS.find((p) => p.id === presetId()) ?? API_PRESETS[0];
  const save = async () => {
    const { id, label, api, baseUrl: usual } = preset();
    const saved = await saveProviderFromOnboarding({
      providerId: id,
      label,
      baseUrl: baseUrl().trim() || usual,
      api,
      apiKey: key().trim(),
    });
    if (saved) props.onDone();
  };
  return (
    <>
      <View class="flex-row flex-wrap gap-1">
        <Each of={API_PRESETS} key={(p) => p.id}>
          {(p) => (
            <Button
              testID={`provider-preset-${p().id}`}
              selected={presetId() === p().id}
              onPress={() => presetId.set(p().id)}
              style={{ borderCurve: "continuous" }}
              class={`h-8 flex-row items-center gap-2 rounded-[8px] px-2.5 ${presetId() === p().id ? FILL.selected : FILL.idle}`}
            >
              <SourceMark provider={p().id} size={15} />
              <Text class="text-[13px] text-foreground">{p().label}</Text>
            </Button>
          )}
        </Each>
      </View>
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
    </>
  );
}

function Ollama(props: { onDone: () => void }) {
  const url = signal(ollamaState().url);
  const found = () => ollamaState().reachable && ollamaState().models.length > 0;
  const line = () => {
    const state = ollamaState();
    if (state.checking) return "正在查找…";
    if (found()) return `找到 ${state.models.length} 个模型：${state.models.slice(0, 4).join("、")}${state.models.length > 4 ? "…" : ""}`;
    return state.reachable ? "Ollama 已启动，但还没有下载模型" : "没有找到 Ollama，启动它以后再查找一次";
  };
  const connect = async () => {
    const base = url().trim().replace(/\/+$/, "") || "http://127.0.0.1:11434";
    const saved = await saveProviderFromOnboarding({
      providerId: "ollama-local",
      label: "Ollama 本地模型",
      baseUrl: `${base}/v1`,
      api: "openai-completions",
      apiKey: "ollama",
      models: ollamaState().models.slice(0, 12).map((id) => ({ id, label: id })),
    });
    if (saved) props.onDone();
  };
  return (
    <>
      <Input
        testID="provider-ollama-url"
        value={url()}
        onChange={(e) => url.set(e.value)}
        placeholder="http://127.0.0.1:11434"
        class={SHEET_INPUT}
      />
      <Text class="text-[12px] text-muted-foreground">{line()}</Text>
      <View class="flex-row justify-end gap-2">
        <MacButton
          testID="provider-ollama-find"
          label="重新查找"
          busy={ollamaState().checking}
          onPress={() => void detectOllama(url())}
        />
        <MacButton
          testID="provider-ollama-save"
          label="接入"
          variant="primary"
          busy={providerSaving()}
          disabled={!found()}
          onPress={() => void connect()}
        />
      </View>
    </>
  );
}

export function ProviderChoices(props: { window: LoginSheetWindow; onDone?: () => void }) {
  const open = signal<ChoiceId | null>(null);
  const show = (next: ChoiceId | null) => {
    LayoutAnimation.easeInEaseOut();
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
        detail="登录 Claude、Codex 等账号，用它的订阅额度"
        open={open() === "subscription"}
        onToggle={() => toggle("subscription")}
      >
        <Subscriptions window={props.window} onStart={done} />
      </Choice>
      <Choice
        id="api"
        icon={<Icon name="key" size={20} tone="fg" />}
        title="API Key"
        detail="填服务商给的密钥，按用量付费"
        open={open() === "api"}
        onToggle={() => toggle("api")}
      >
        <ApiKey onDone={done} />
      </Choice>
      <Choice
        id="ollama"
        icon={<BrandMark vendor="ollama" size={22} />}
        title="Ollama 本地模型"
        detail="用这台 Mac 上的开源模型，不联网"
        open={open() === "ollama"}
        last
        onToggle={() => toggle("ollama")}
      >
        <Ollama onDone={done} />
      </Choice>
    </SheetCard>
  );
}

export function AddProviderSheet(props: { open: boolean; onClose: () => void }) {
  return (
    <Dialog
      testID="provider-sheet"
      open={props.open}
      animation="fade"
      accessibilityLabel="添加服务商"
      onOpenChange={(e) => {
        if (!e.open) props.onClose();
      }}
      backdropClass="bg-black/20"
      style={SHEET_FRAME}
      class={SHEET_CLASS}
    >
      <Text class="pb-4 text-[15px] font-medium text-foreground">添加服务商</Text>
      <ProviderChoices window="settings" onDone={props.onClose} />
      <View class="flex-row justify-end pt-5">
        <MacButton testID="provider-sheet-close" label="取消" onPress={props.onClose} />
      </View>
    </Dialog>
  );
}
