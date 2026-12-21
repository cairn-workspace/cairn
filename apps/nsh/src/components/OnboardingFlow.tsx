import {
  cleanup,
  createMotion,
  Easing,
  effect,
  Image,
  keymap,
  LayoutAnimation,
  Scroll,
  signal,
  Text,
  token,
  View,
} from "nsh";
import { Button, Input, TitleBar } from "nsh/base";
import previewMain from "../../assets/preview-main.png";
import previewWork from "../../assets/preview-work.png";
import { openMacPermissionPane } from "../api/cairn-client";
import {
  bootstrapData,
  closeOnboarding,
  connectedMcpIds,
  detectOllama,
  macPerms,
  macPermsChecking,
  ollamaState,
  onboardingStep,
  openSettings,
  providerSaving,
  refreshMacPerms,
  saveProviderFromOnboarding,
  showToast,
} from "../store/app-store";
import { BrandMark, Icon, ModelMark, ToolBrandTile } from "../ui/icons";
import { glassCapsuleStyle, StatusBadge, StatusDot } from "../ui/primitives";

const STEPS = ["models", "tools", "permissions", "preview"] as const;

const MCP_CATALOG = [
  { id: "github", name: "GitHub", desc: "PR 与评审", placeholder: "https://api.githubcopilot.com/mcp/" },
  { id: "linear", name: "Linear", desc: "需求与迭代", placeholder: "https://mcp.linear.app/mcp" },
  { id: "notion", name: "Notion", desc: "文档与知识库", placeholder: "https://mcp.notion.com/mcp" },
  { id: "slack", name: "Slack", desc: "私聊与通知", placeholder: "Slack 应用凭据（Settings → 聊天应用）" },
  { id: "sentry", name: "Sentry", desc: "线上错误追踪", placeholder: "https://mcp.sentry.dev/mcp" },
  { id: "vercel", name: "Vercel", desc: "部署与日志", placeholder: "https://mcp.vercel.com" },
  { id: "supabase", name: "Supabase", desc: "数据库与 Auth", placeholder: "https://mcp.supabase.com/mcp" },
  { id: "cloudflare", name: "Cloudflare", desc: "Workers 与 DNS", placeholder: "https://bindings.mcp.cloudflare.com/mcp" },
  { id: "stripe", name: "Stripe", desc: "账单与支付", placeholder: "https://mcp.stripe.com" },
  { id: "posthog", name: "PostHog", desc: "行为分析", placeholder: "https://mcp.posthog.com/mcp" },
  { id: "datadog", name: "Datadog", desc: "指标与监控", placeholder: "https://mcp.datadoghq.com" },
  { id: "figma", name: "Figma", desc: "设计稿标注", placeholder: "https://mcp.figma.com/mcp" },
  { id: "huggingface", name: "Hugging Face", desc: "模型与数据集", placeholder: "https://huggingface.co/mcp" },
  { id: "google", name: "Google Workspace", desc: "邮件与日历", placeholder: "通过 OAuth 接入" },
  { id: "playwright", name: "Playwright", desc: "浏览器自动化", placeholder: "npx @playwright/mcp@latest" },
  { id: "postgres", name: "Postgres", desc: "只读 SQL 查询", placeholder: "postgresql://user@localhost/db" },
  { id: "context7", name: "Context7", desc: "最新框架文档", placeholder: "https://mcp.context7.com/mcp" },
  { id: "jira", name: "Jira", desc: "研发流程管理", placeholder: "https://mcp.atlassian.com/v1/mcp" },
];

const API_PRESETS = [
  { id: "anthropic", label: "Anthropic", api: "anthropic-messages" as const, baseUrl: "https://api.anthropic.com" },
  { id: "openai", label: "OpenAI", api: "openai-responses" as const, baseUrl: "https://api.openai.com/v1" },
  { id: "openrouter", label: "OpenRouter", api: "openai-completions" as const, baseUrl: "https://openrouter.ai/api/v1" },
  { id: "deepseek", label: "DeepSeek", api: "openai-completions" as const, baseUrl: "https://api.deepseek.com/v1" },
];

function ModelsStep() {
  const expanded = signal<"sub" | "api" | "ollama" | null>(null);
  const presetId = signal("anthropic");
  const apiKey = signal("");
  const customBaseUrl = signal("");
  const ollamaUrl = signal(ollamaState().url);

  const toggleSection = (next: "sub" | "api" | "ollama") => {
    LayoutAnimation.easeInEaseOut();
    const target = expanded() === next ? null : next;
    expanded.set(target);
    if (target === "ollama") void detectOllama(ollamaUrl());
  };

  const activePreset = () => API_PRESETS.find((p) => p.id === presetId()) ?? API_PRESETS[0];
  const subCount = () => {
    const boot = bootstrapData();
    return (
      (boot?.claudeSubscriptions?.length ?? 0) +
      (boot?.antigravitySubscriptions?.length ?? 0) +
      (boot?.devinSubscriptions?.length ?? 0)
    );
  };
  const modelList = () => bootstrapData()?.topModels?.models ?? [];

  const handleSaveApiKey = async () => {
    const key = apiKey().trim();
    if (!key) {
      showToast("请先输入 API Key");
      return;
    }
    const preset = activePreset();
    const ok = await saveProviderFromOnboarding({
      providerId: preset.id,
      label: preset.label,
      baseUrl: customBaseUrl().trim() || preset.baseUrl,
      api: preset.api,
      apiKey: key,
    });
    if (ok) {
      apiKey.set("");
      LayoutAnimation.easeInEaseOut();
      expanded.set(null);
    }
  };

  const handleConnectOllama = async () => {
    const state = ollamaState();
    const base = ollamaUrl().trim().replace(/\/+$/, "") || "http://127.0.0.1:11434";
    const ok = await saveProviderFromOnboarding({
      providerId: "ollama-local",
      label: "Ollama 本地模型",
      baseUrl: `${base}/v1`,
      api: "openai-completions",
      apiKey: "ollama",
      models: state.models.slice(0, 12).map((id) => ({ id, label: id })),
    });
    if (ok) {
      LayoutAnimation.easeInEaseOut();
      expanded.set(null);
    }
  };

  return (
    <Scroll class="w-full max-w-[600px]" contentClass="items-center gap-5 py-4 px-2">
      <View class="h-14 w-14 rounded-2xl border border-accent/30 bg-accent/15 items-center justify-center shadow-lg">
        <Icon name="sparkles" size={26} tone="accent" />
      </View>

      <View class="items-center gap-1.5">
        <Text class="text-[30px] font-semibold text-foreground">接入你的模型</Text>
        <Text class="text-[14.5px] text-muted-foreground text-center">
          订阅账号、API Key 或本机 Ollama 本地模型，任选其一即可开始。
        </Text>
      </View>

      <View class="w-full rounded-2xl bg-onboard-card border border-onboard-divider overflow-hidden">
        <View class="border-b border-onboard-divider">
          <View class="flex-row items-center gap-3 px-4 py-3.5">
            <View class="h-9 w-9 rounded-xl bg-accent-soft items-center justify-center">
              <Icon name="sparkles" size={18} tone="accent" />
            </View>
            <View class="flex-1 gap-0.5">
              <View class="flex-row items-center gap-2">
                <Text class="text-[15px] font-semibold text-foreground">订阅账号</Text>
                <If when={subCount() > 0}>
                  <StatusBadge label={`已同步 ${subCount()} 个`} tone="running" />
                </If>
              </View>
              <Text class="text-[13px] text-muted-foreground">
                沿用本机已有 CLI 登录态与订阅额度
              </Text>
            </View>
            <Button
              testID="onboard-sub-toggle"
              onPress={() => toggleSection("sub")}
              class="h-7 rounded-lg bg-glass-pill border border-glass-border px-3 items-center justify-center hover:bg-sidebar-accent active:scale-[0.97] transition-all duration-150"
            >
              <Text class="text-[13.5px] font-medium text-foreground">
                {expanded() === "sub" ? "收起" : "查看"}
              </Text>
            </Button>
          </View>
          <If when={expanded() === "sub"}>
            <View class="px-4 pb-4 pt-1 gap-2.5">
              <Text class="text-[13px] text-muted-foreground">
                {modelList().length > 0
                  ? `当前服务端已可用 ${modelList().length} 个模型：`
                  : "未检测到服务端连接，完成引导后可在设置 → 模型中绑定订阅。"}
              </Text>
              <View class="flex-row flex-wrap gap-1.5">
                <Each of={modelList().slice(0, 6)} key={(m) => m.id ?? m.label ?? ""}>
                  {(m) => (
                    <View class="rounded-full border border-hairline bg-glass-pill px-2.5 py-1 flex-row items-center gap-1.5">
                      <ModelMark provider={m().provider} modelId={m().modelId ?? m().id ?? m().label ?? ""} size={13} />
                      <Text class="text-[12.5px] text-foreground">{m().label ?? m().name ?? m().modelId}</Text>
                    </View>
                  )}
                </Each>
              </View>
              <View class="flex-row gap-2 pt-1">
                <Button
                  onPress={() => openSettings("models")}
                  class="h-7 rounded-full border border-glass-border bg-glass-surface px-3 items-center justify-center hover:bg-sidebar-accent"
                >
                  <Text class="text-[13px] text-foreground">打开完整模型路由</Text>
                </Button>
              </View>
            </View>
          </If>
        </View>

        <View class="border-b border-onboard-divider">
          <View class="flex-row items-center gap-3 px-4 py-3.5">
            <View class="h-9 w-9 rounded-xl bg-status-waiting-soft items-center justify-center">
              <Icon name="key" size={17} tone="waiting" />
            </View>
            <View class="flex-1 gap-0.5">
              <Text class="text-[15px] font-semibold text-foreground">API Key</Text>
              <Text class="text-[13px] text-muted-foreground">
                填入服务商密钥，直接写入 Cairn 服务端
              </Text>
            </View>
            <Button
              testID="onboard-api-toggle"
              onPress={() => toggleSection("api")}
              class="h-7 rounded-lg bg-glass-pill border border-glass-border px-3 items-center justify-center hover:bg-sidebar-accent active:scale-[0.97] transition-all duration-150"
            >
              <Text class="text-[13.5px] font-medium text-foreground">
                {expanded() === "api" ? "收起" : "配置"}
              </Text>
            </Button>
          </View>
          <If when={expanded() === "api"}>
            <View testID="onboard-api-form" class="px-4 pb-4 pt-1 gap-2.5">
              <View class="flex-row flex-wrap gap-1.5">
                <Each of={API_PRESETS} key={(p) => p.id}>
                  {(p) => (
                    <Button
                      onPress={() => presetId.set(p().id)}
                      class={`h-7 rounded-full px-3 items-center justify-center border ${
                        presetId() === p().id
                          ? "bg-primary border-primary"
                          : "bg-glass-pill border-glass-border hover:bg-sidebar-accent"
                      }`}
                    >
                      <Text
                        class={`text-[13px] font-medium ${
                          presetId() === p().id ? "text-primary-foreground" : "text-foreground"
                        }`}
                      >
                        {p().label}
                      </Text>
                    </Button>
                  )}
                </Each>
              </View>
              <Input
                testID="onboard-api-key-input"
                value={apiKey()}
                onChange={(e) => apiKey.set(e.value)}
                masked
                placeholder={`输入 ${activePreset().label} API Key`}
                class="h-9 rounded-xl border border-hairline bg-background px-3 text-[13.5px] text-foreground"
              />
              <Input
                value={customBaseUrl()}
                onChange={(e) => customBaseUrl.set(e.value)}
                placeholder={`可选 Base URL（默认 ${activePreset().baseUrl}）`}
                class="h-9 rounded-xl border border-hairline bg-background px-3 text-[13.5px] text-foreground"
              />
              <View class="flex-row items-center gap-2">
                <Button
                  disabled={providerSaving()}
                  onPress={() => void handleSaveApiKey()}
                  class="h-8 rounded-lg bg-accent px-4 items-center justify-center active:scale-[0.97] transition-all duration-150"
                >
                  <Text class="text-[13.5px] font-medium text-accent-foreground">
                    {providerSaving() ? "保存中…" : "保存并接入"}
                  </Text>
                </Button>
                <Text class="text-[12px] text-muted-foreground">密钥仅提交至服务端，不在本地落盘或回显</Text>
              </View>
            </View>
          </If>
        </View>

        <View>
          <View class="flex-row items-center gap-3 px-4 py-3.5">
            <View class="h-9 w-9 rounded-xl bg-glass-pill border border-glass-border items-center justify-center">
              <Icon name="server" size={17} tone="fg" />
            </View>
            <View class="flex-1 gap-0.5">
              <View class="flex-row items-center gap-2">
                <Text class="text-[15px] font-semibold text-foreground">Ollama 本地模型</Text>
                <If when={ollamaState().reachable}>
                  <StatusBadge label={`发现 ${ollamaState().models.length} 个模型`} tone="running" />
                </If>
                <If when={!ollamaState().reachable && !ollamaState().checking}>
                  <StatusBadge label="未运行" tone="done" />
                </If>
              </View>
              <Text class="text-[13px] text-muted-foreground">
                直连本机 127.0.0.1:11434，完全离线运行开源模型
              </Text>
            </View>
            <Button
              testID="onboard-ollama-toggle"
              onPress={() => toggleSection("ollama")}
              class="h-7 rounded-lg bg-glass-pill border border-glass-border px-3 items-center justify-center hover:bg-sidebar-accent active:scale-[0.97] transition-all duration-150"
            >
              <Text class="text-[13.5px] font-medium text-foreground">
                {expanded() === "ollama" ? "收起" : "检测"}
              </Text>
            </Button>
          </View>
          <If when={expanded() === "ollama"}>
            <View testID="onboard-ollama-panel" class="px-4 pb-4 pt-1 gap-2.5">
              <View class="flex-row items-center gap-2">
                <Input
                  value={ollamaUrl()}
                  onChange={(e) => ollamaUrl.set(e.value)}
                  placeholder="http://127.0.0.1:11434"
                  class="flex-1 h-9 rounded-xl border border-hairline bg-background px-3 text-[13.5px] text-foreground"
                />
                <Button
                  onPress={() => void detectOllama(ollamaUrl())}
                  class="h-9 rounded-full border border-glass-border bg-glass-surface px-3.5 items-center justify-center hover:bg-sidebar-accent"
                >
                  <Text class="text-[13px] font-medium text-foreground">
                    {ollamaState().checking ? "探测中…" : "重新检测"}
                  </Text>
                </Button>
              </View>
              <If when={ollamaState().reachable && ollamaState().models.length > 0}>
                <View class="gap-2">
                  <View class="flex-row flex-wrap gap-1.5">
                    <Each of={ollamaState().models.slice(0, 8)} key={(m) => m}>
                      {(m) => (
                        <View class="rounded-full bg-status-running-soft px-2.5 py-0.5">
                          <Text class="text-[12.5px] text-status-running">{m()}</Text>
                        </View>
                      )}
                    </Each>
                  </View>
                  <Button
                    disabled={providerSaving()}
                    onPress={() => void handleConnectOllama()}
                    class="self-start h-8 rounded-full bg-accent px-4 items-center justify-center"
                  >
                    <Text class="text-[13.5px] font-medium text-accent-foreground">一键接入 Ollama</Text>
                  </Button>
                </View>
              </If>
              <If when={!ollamaState().reachable && !ollamaState().checking}>
                <Text class="text-[13px] text-muted-foreground">
                  暂未探测到本机 Ollama（{ollamaState().error ?? "端口未监听"}）。启动 Ollama 后点「重新检测」即可自动发现模型。
                </Text>
              </If>
            </View>
          </If>
        </View>
      </View>
    </Scroll>
  );
}

function ToolsStep() {
  const showAll = signal(false);
  const activeToolId = signal<string | null>(null);
  const customUrl = signal("");

  const visibleItems = () => (showAll() ? MCP_CATALOG : MCP_CATALOG.slice(0, 12));
  const rowStarts = () => {
    const out: number[] = [];
    const total = visibleItems().length;
    for (let i = 0; i < total; i += 3) out.push(i);
    return out;
  };
  const selectedTool = () => MCP_CATALOG.find((t) => t.id === activeToolId()) ?? null;
  const fadeGradient = () => `linear-gradient(to bottom, transparent 0%, ${token("onboard-bg")} 92%)`;

  const toggleAll = () => {
    LayoutAnimation.easeInEaseOut();
    showAll.update((v) => !v);
  };

  return (
    <View class="w-full max-w-[820px] items-center gap-4 px-2">
      <View class="h-14 w-14 rounded-2xl border border-brand-mcp/35 bg-brand-mcp/15 items-center justify-center shadow-lg">
        <BrandMark vendor="mcp" size={30} colored />
      </View>

      <View class="items-center gap-1">
        <Text class="text-[30px] font-semibold text-foreground">接入常用工具</Text>
        <Text class="text-[14.5px] text-muted-foreground text-center">
          通过 MCP 让 Coordinator 和 Worker 直接操作代码库、文档、监控与消息通道。
        </Text>
      </View>

      <If when={selectedTool()}>
        {(tool) => (
          <View class="w-full rounded-2xl border border-brand-mcp/30 bg-onboard-card px-4 py-3 flex-row items-center gap-3">
            <ToolBrandTile slug={tool().id} name={tool().name} size={32} />
            <View class="flex-1 gap-1">
              <Text class="text-[14px] font-semibold text-foreground">配置 {tool().name}</Text>
              <Input
                value={customUrl()}
                onChange={(e) => customUrl.set(e.value)}
                placeholder={tool().placeholder}
                class="h-8 rounded-lg border border-hairline bg-background px-2.5 text-[13px] text-foreground"
              />
            </View>
            <Button
              onPress={() => {
                connectedMcpIds.update((prev) => ({ ...prev, [tool().id]: true }));
                showToast(`已标记 ${tool().name}（可在设置 → 应用完成 OAuth 授权）`);
                LayoutAnimation.easeInEaseOut();
                activeToolId.set(null);
                customUrl.set("");
              }}
              class="h-8 rounded-full bg-accent px-3.5 items-center justify-center"
            >
              <Text class="text-[13px] font-medium text-accent-foreground">保存</Text>
            </Button>
            <Button
              onPress={() => {
                LayoutAnimation.easeInEaseOut();
                activeToolId.set(null);
              }}
              class="h-8 w-8 rounded-full hover:bg-glass-pill items-center justify-center"
            >
              <Icon name="close" size={16} tone="muted" />
            </Button>
          </View>
        )}
      </If>

      <View class="w-full" style={{ position: "relative" }}>
        <Scroll
          class="w-full"
          style={showAll() ? { maxHeight: 336 } : undefined}
          contentClass={showAll() ? "gap-0 pb-10" : "gap-0"}
        >
          <Each of={rowStarts()} key={(i) => String(i)}>
            {(start) => (
              <View class="flex-row gap-5 border-b border-onboard-divider py-3">
                <Each of={visibleItems().slice(start(), start() + 3)} key={(t) => t.id}>
                  {(tool) => {
                    const isAdded = () => Boolean(connectedMcpIds()[tool().id]);
                    return (
                      <View class="flex-1 flex-row items-center gap-2.5">
                        <ToolBrandTile slug={tool().id} name={tool().name} size={32} />
                        <View class="flex-1">
                          <Text class="text-[14px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
                            {tool().name}
                          </Text>
                          <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                            {tool().desc}
                          </Text>
                        </View>
                        <Button
                          testID={`mcp-add-${tool().id}`}
                          onPress={() => {
                            if (isAdded()) {
                              openSettings("apps");
                              return;
                            }
                            LayoutAnimation.easeInEaseOut();
                            customUrl.set("");
                            activeToolId.set(tool().id);
                          }}
                          class={`h-7 rounded-lg px-2.5 items-center justify-center border active:scale-[0.96] transition-all duration-150 ${
                            isAdded()
                              ? "bg-status-running-soft border-status-running/30"
                              : "bg-glass-pill border-glass-border hover:bg-sidebar-accent"
                          }`}
                        >
                          <Text
                            class={`text-[12.5px] font-medium ${
                              isAdded() ? "text-status-running" : "text-foreground"
                            }`}
                          >
                            {isAdded() ? "已添加" : "添加"}
                          </Text>
                        </Button>
                      </View>
                    );
                  }}
                </Each>
              </View>
            )}
          </Each>
        </Scroll>

        <If when={showAll()}>
          <View
            style={{
              position: "absolute",
              left: 0,
              right: 0,
              bottom: 0,
              height: 44,
              backgroundImage: fadeGradient(),
              pointerEvents: "none",
            }}
          />
        </If>
      </View>

      <Button
        testID="mcp-show-all-btn"
        onPress={toggleAll}
        class="h-8 rounded-full px-4 hover:bg-glass-pill items-center justify-center transition-colors"
      >
        <Text class="text-[13.5px] font-medium text-muted-foreground">
          {showAll() ? "收起列表" : `查看全部（${MCP_CATALOG.length}）`}
        </Text>
      </Button>
    </View>
  );
}

function PermissionsStep() {
  const perms = () => macPerms();
  const computerUseReady = () => perms().accessibility && perms().screenRecording;

  const grantPane = async (pane: "accessibility" | "screen" | "notifications", label: string) => {
    const opened = await openMacPermissionPane(pane);
    showToast(opened ? `已打开系统设置：${label}` : `请手动在系统设置 → 隐私与安全性中开启「${label}」`);
  };

  return (
    <Scroll class="w-full max-w-[600px]" contentClass="items-center gap-5 py-4 px-2">
      <View class="h-14 w-14 rounded-2xl border border-accent/30 bg-accent/15 items-center justify-center shadow-lg">
        <Icon name="shield" size={28} tone="accent" />
      </View>

      <View class="items-center gap-1.5">
        <Text class="text-[30px] font-semibold text-foreground">系统授权与跨应用协作</Text>
        <Text class="text-[14.5px] text-muted-foreground text-center">
          Computer Use 内置 cua-driver（仅授权给 Cairn 本身），屏幕感知与跨应用操作统一在此开启。
        </Text>
      </View>

      <View class="w-full rounded-2xl bg-onboard-card border border-onboard-divider overflow-hidden">
        <View class="flex-row items-center gap-3 px-4 py-3.5 border-b border-onboard-divider">
          <View class="h-9 w-9 rounded-xl bg-accent-soft items-center justify-center">
            <Icon name="accessibility" size={18} tone="accent" />
          </View>
          <View class="flex-1 gap-0.5">
            <Text class="text-[14.5px] font-semibold text-foreground">辅助功能（Accessibility）</Text>
            <Text class="text-[12.5px] text-muted-foreground">读取前台窗口元素树并执行精准点击与输入</Text>
          </View>
          <If when={perms().accessibility}>
            <StatusBadge label="已授权" tone="running" />
          </If>
          <If when={!perms().accessibility}>
            <Button
              onPress={() => void grantPane("accessibility", "辅助功能")}
              class="h-7 rounded-lg bg-glass-pill border border-glass-border px-3 items-center justify-center hover:bg-sidebar-accent active:scale-[0.97] transition-all duration-150"
            >
              <Text class="text-[13px] font-medium text-foreground">前往授权</Text>
            </Button>
          </If>
        </View>

        <View class="flex-row items-center gap-3 px-4 py-3.5 border-b border-onboard-divider">
          <View class="h-9 w-9 rounded-xl bg-brand-sentry/15 items-center justify-center">
            <Icon name="eye" size={18} tone="brand-sentry" />
          </View>
          <View class="flex-1 gap-0.5">
            <Text class="text-[14.5px] font-semibold text-foreground">屏幕录制（Screen Recording）</Text>
            <Text class="text-[12.5px] text-muted-foreground">截取窗口画面用于视觉验证与屏幕感知</Text>
          </View>
          <If when={perms().screenRecording}>
            <StatusBadge label="已授权" tone="running" />
          </If>
          <If when={!perms().screenRecording}>
            <Button
              onPress={() => void grantPane("screen", "屏幕录制")}
              class="h-7 rounded-lg bg-glass-pill border border-glass-border px-3 items-center justify-center hover:bg-sidebar-accent active:scale-[0.97] transition-all duration-150"
            >
              <Text class="text-[13px] font-medium text-foreground">前往授权</Text>
            </Button>
          </If>
        </View>

        <View class="flex-row items-center gap-3 px-4 py-3.5 border-b border-onboard-divider">
          <View class="h-9 w-9 rounded-xl bg-status-waiting-soft items-center justify-center">
            <Icon name="bell" size={18} tone="waiting" />
          </View>
          <View class="flex-1 gap-0.5">
            <Text class="text-[14.5px] font-semibold text-foreground">系统通知（Notifications）</Text>
            <Text class="text-[12.5px] text-muted-foreground">Worker 完成或需要你拍板时第一时间提醒</Text>
          </View>
          <Button
            onPress={() => void grantPane("notifications", "通知")}
            class="h-7 rounded-lg bg-glass-pill border border-glass-border px-3 items-center justify-center hover:bg-sidebar-accent active:scale-[0.97] transition-all duration-150"
          >
            <Text class="text-[13px] font-medium text-foreground">去设置</Text>
          </Button>
        </View>

        <View class="flex-row items-center gap-3 px-4 py-3.5 border-b border-onboard-divider">
          <View class="h-9 w-9 rounded-xl bg-brand-context7/15 items-center justify-center">
            <Icon name="pointer" size={18} tone="brand-context7" />
          </View>
          <View class="flex-1 gap-0.5">
            <Text class="text-[14.5px] font-semibold text-foreground">Computer Use（内置 cua-driver）</Text>
            <Text class="text-[12.5px] text-muted-foreground">仅随 Cairn 宿主签名授权，无需单独给第三方脚本开权限</Text>
          </View>
          <StatusBadge
            label={computerUseReady() ? "已就绪" : "待双授权"}
            tone={computerUseReady() ? "running" : "waiting"}
          />
        </View>

        <View class="flex-row items-center gap-3 px-4 py-3.5">
          <View class="h-9 w-9 rounded-xl bg-brand-google/15 items-center justify-center">
            <Icon name="globe" size={18} tone="brand-google" />
          </View>
          <View class="flex-1 gap-0.5">
            <Text class="text-[14.5px] font-semibold text-foreground">浏览器控制（内置浏览器 / Browser MCP）</Text>
            <Text class="text-[12.5px] text-muted-foreground">让 Coordinator 和 Worker 直接操作浏览器标签页，按需接管登录</Text>
          </View>
          <Button
            onPress={() => openSettings("machines")}
            class="h-7 rounded-lg bg-glass-pill border border-glass-border px-3 items-center justify-center hover:bg-sidebar-accent active:scale-[0.97] transition-all duration-150"
          >
            <Text class="text-[13px] font-medium text-foreground">查看状态</Text>
          </Button>
        </View>
      </View>

      <Button
        testID="onboard-recheck-perms-btn"
        onPress={() => void refreshMacPerms()}
        class="h-8 rounded-lg px-3.5 flex-row items-center gap-1.5 border border-glass-border bg-glass-surface hover:bg-sidebar-accent active:scale-[0.97] transition-all duration-150"
      >
        <Icon name="refresh" size={15} tone="muted" />
        <Text class="text-[13px] font-medium text-foreground">
          {macPermsChecking() ? "检测中…" : "重新检测系统授权"}
        </Text>
      </Button>
    </Scroll>
  );
}

function PreviewStep() {
  return (
    <View class="w-full max-w-[920px] flex-row items-center gap-8 px-4">
      <View class="w-[240px] gap-3">
        <Text class="text-[32px] font-semibold text-foreground" style={{ lineHeight: 39 }}>
          准备好开始了吗
        </Text>
        <Text class="text-[14.5px] text-muted-foreground" style={{ lineHeight: 20 }}>
          对话、产物预览、原生终端与执行机调度都在同一个轻量窗口中协同。
        </Text>
      </View>

      <View class="flex-1 gap-3">
        <View class="rounded-2xl border border-glass-border bg-onboard-card overflow-hidden shadow-xl">
          <View class="bg-card items-center justify-center p-1.5">
            <Image src={previewMain} style={{ width: "100%", height: 270, objectFit: "contain" }} />
          </View>
          <View class="px-4 py-2.5 flex-row items-center justify-between border-t border-onboard-divider">
            <View class="flex-row items-center gap-2">
              <Icon name="monitor" size={16} tone="accent" />
              <Text class="text-[13.5px] font-medium text-foreground">原生 macOS 27 工作台</Text>
            </View>
            <Text class="text-[12px] text-muted-foreground">本机实拍预览</Text>
          </View>
        </View>

        <View class="flex-row gap-3">
          <View class="flex-1 rounded-2xl border border-glass-border bg-onboard-card overflow-hidden">
            <View class="bg-card items-center justify-center p-1">
              <Image src={previewWork} style={{ width: "100%", height: 92, objectFit: "contain" }} />
            </View>
            <View class="px-3.5 py-2 flex-row items-center gap-2 border-t border-onboard-divider">
              <Icon name="box" size={15} tone="brand-claude" />
              <Text class="text-[13px] font-medium text-foreground">Outputs（Make）产物</Text>
            </View>
          </View>

          <View class="flex-1 rounded-2xl border border-glass-border bg-onboard-card p-3.5 justify-between">
            <View class="flex-row items-center justify-between">
              <View class="flex-row items-center gap-1.5">
                <Icon name="terminal" size={15} tone="running" />
                <Text class="text-[13px] font-medium text-foreground">原生终端与零常驻 WebView</Text>
              </View>
              <StatusDot tone="running" size={6} />
            </View>
            <Text class="text-[12.5px] text-muted-foreground" style={{ lineHeight: 17 }}>
              内置真实本机 zsh 终端；HTML 产物仅在预览时懒加载沙箱 WebView，离开即销毁释放内存。
            </Text>
          </View>
        </View>
      </View>
    </View>
  );
}

export function OnboardingFlow() {
  const step = () => onboardingStep();
  const isFirst = () => step() === 0;
  const isLast = () => step() >= STEPS.length - 1;
  const direction = signal(1);
  const stageMotion = createMotion({ initial: { opacity: 1, translateX: 0 } });
  let prevStep = step();

  effect(() => {
    const cur = step();
    if (cur === prevStep) return;
    const dir = cur > prevStep ? 1 : -1;
    prevStep = cur;
    direction.set(dir);
    void stageMotion.play({
      duration: 240,
      easing: Easing.out(Easing.cubic),
      keyframes: {
        opacity: [0.15, 1],
        translateX: [dir * 32, 0],
      },
    });
  });

  const jumpTo = (target: number) => {
    const clamped = Math.max(0, Math.min(STEPS.length - 1, target));
    if (clamped === step()) return;
    onboardingStep.set(clamped);
    if (clamped === 2) void refreshMacPerms();
  };

  const goNext = () => {
    if (isLast()) {
      closeOnboarding(true);
      showToast("已进入 Cairn 工作台");
      return;
    }
    jumpTo(step() + 1);
  };

  const goBack = () => {
    if (!isFirst()) jumpTo(step() - 1);
  };

  const unbind = keymap.bind(
    {
      return: () => goNext(),
      enter: () => goNext(),
      escape: () => goBack(),
    },
    { when: "notEditing" },
  );
  cleanup(unbind);

  return (
    <View testID="onboarding-overlay" class="flex-1 bg-onboard-bg">
      <TitleBar class="h-12 w-full px-4" />

      <View
        class="flex-1 items-center justify-center px-8 pb-4"
        style={stageMotion.style}
      >
        <If when={step() === 0}>
          <ModelsStep />
        </If>
        <If when={step() === 1}>
          <ToolsStep />
        </If>
        <If when={step() === 2}>
          <PermissionsStep />
        </If>
        <If when={step() === 3}>
          <PreviewStep />
        </If>
      </View>

      <View class="h-20 px-7 flex-row items-center justify-between">
        <View class="w-40 items-start">
          <If when={!isFirst()}>
            <Button
              testID="onboard-back-btn"
              accessibilityLabel="上一步"
              onPress={goBack}
              style={{ ...glassCapsuleStyle, width: 42, height: 42 }}
              class="border border-glass-border bg-glass-surface items-center justify-center hover:bg-sidebar-accent active:scale-95 transition-transform"
            >
              <Icon name="chevron-left" size={18} tone="fg" />
            </Button>
          </If>
        </View>

        <View class="flex-row items-center gap-2">
          <Each of={STEPS} key={(s) => s}>
            {(s, idx) => (
              <Button
                accessibilityLabel={`跳到第 ${idx() + 1} 步`}
                onPress={() => jumpTo(idx())}
                class="py-2"
              >
                <View
                  class={`h-1 rounded-full transition-all ${
                    step() === idx() ? "w-10 bg-foreground" : "w-3 bg-muted-foreground/30"
                  }`}
                />
              </Button>
            )}
          </Each>
        </View>

        <View class="w-40 items-end">
          <If when={isFirst()}>
            <Button
              testID="onboard-skip-btn"
              onPress={goNext}
              style={glassCapsuleStyle}
              class="h-10 flex-row items-center gap-2 border border-glass-border bg-glass-surface px-4 hover:bg-sidebar-accent active:scale-95 transition-transform"
            >
              <Text class="text-[14px] font-medium text-foreground">继续</Text>
              <Icon name="return" size={15} tone="muted" />
            </Button>
          </If>
          <If when={!isFirst()}>
            <Button
              testID="onboard-next-btn"
              onPress={goNext}
              style={glassCapsuleStyle}
              class="h-10 flex-row items-center gap-2 border border-glass-border bg-glass-surface px-5 hover:bg-sidebar-accent active:scale-95 transition-transform"
            >
              <Text class="text-[14px] font-medium text-foreground">
                {isLast() ? "进入 Cairn" : "继续"}
              </Text>
              <Icon name="return" size={15} tone="muted" />
            </Button>
          </If>
        </View>
      </View>
    </View>
  );
}
