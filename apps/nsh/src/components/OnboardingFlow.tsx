import {
  cleanup,
  createMotion,
  Easing,
  effect,
  Image,
  type JSX,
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
import appIcon from "../../assets/icon.png";
import cuaDriverIcon from "../../assets/cua-driver.png";
import previewWork from "../../assets/preview-work.png";
import { openMacPermissionPane } from "../api/cairn-client";
import {
  closeOnboarding,
  connectedMcpIds,
  macPerms,
  macPermsChecking,
  onboardingStep,
  openSettings,
  refreshMacPerms,
  showToast,
} from "../store/app-store";
import { AppBrandTile, BrandMark, Icon, SourceMark, SystemIcon } from "../ui/icons";
import { glassCapsuleStyle, MacButton, StatusBadge, StatusDot } from "../ui/primitives";
import { ProviderChoices } from "./ProviderChoices";
import { SHEET_INPUT } from "../ui/settings-parts";
import { ELEVATION, FILL, surfaceShellClass } from "../ui/surface-tokens";
import { AppScroll } from "../ui/app-scroll";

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

function StepHero(props: { title: string; detail: string; children?: JSX.Element }) {
  return (
    <View class="items-center gap-4">
      <View class="h-14 flex-row items-center justify-center gap-2.5">{props.children}</View>
      <View class="items-center gap-1.5">
        <Text class="text-[30px] font-semibold text-foreground">{props.title}</Text>
        <Text class="text-[14.5px] text-muted-foreground text-center">{props.detail}</Text>
      </View>
    </View>
  );
}

function HeroTile(props: { children?: JSX.Element }) {
  return (
    <View
      class="h-14 w-14 items-center justify-center rounded-[14px] border-[0.5px] border-hairline bg-card"
      style={{ borderCurve: "continuous" }}
    >
      {props.children}
    </View>
  );
}

const HERO_MODELS = ["claude", "codex", "antigravity", "deepseek"] as const;
const HERO_TOOLS = ["github", "slack", "notion", "linear"] as const;

function ModelsStep() {
  return (
    <AppScroll class="w-full max-w-[600px]" contentClass="items-center gap-6 py-4 px-2">
      <StepHero title="接入你的模型" detail="订阅账号、API Key 或本机 Ollama 本地模型，任选其一即可开始。">
        <Each of={HERO_MODELS} key={(id) => id}>
          {(id) => (
            <HeroTile>
              <SourceMark provider={id()} size={30} />
            </HeroTile>
          )}
        </Each>
      </StepHero>
      <View class="w-full">
        <ProviderChoices window="main" />
      </View>
    </AppScroll>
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
      <StepHero
        title="接入常用工具"
        detail="通过 MCP 让 Coordinator 和 Worker 直接操作代码库、文档、监控与消息通道。"
      >
        <Each of={HERO_TOOLS} key={(id) => id}>
          {(id) => (
            <HeroTile>
              <BrandMark vendor={id()} size={30} />
            </HeroTile>
          )}
        </Each>
      </StepHero>

      <If when={selectedTool()}>
        {(tool) => (
          <View class="w-full rounded-2xl border border-brand-mcp/30 bg-onboard-card px-4 py-3 flex-row items-center gap-3">
            <AppBrandTile slug={tool().id} name={tool().name} size={32} />
            <View class="flex-1 gap-1">
              <Text class="text-[14px] font-semibold text-foreground">配置 {tool().name}</Text>
              <Input
                value={customUrl()}
                onChange={(e) => customUrl.set(e.value)}
                placeholder={tool().placeholder}
                class={SHEET_INPUT}
              />
            </View>
            <MacButton
              testID="onboard-tool-save"
              label="保存"
              variant="primary"
              onPress={() => {
                connectedMcpIds.update((prev) => ({ ...prev, [tool().id]: true }));
                LayoutAnimation.easeInEaseOut();
                activeToolId.set(null);
                customUrl.set("");
              }}
            />
            <Button
              onPress={() => {
                LayoutAnimation.easeInEaseOut();
                activeToolId.set(null);
              }}
              class="h-8 w-8 rounded-full hover:bg-foreground/[0.055] items-center justify-center"
            >
              <Icon name="close" size={16} tone="muted" />
            </Button>
          </View>
        )}
      </If>

      <View class="w-full" style={{ position: "relative" }}>
        <AppScroll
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
                        <AppBrandTile slug={tool().id} name={tool().name} size={32} />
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
                          class={`h-7 rounded-lg px-2.5 items-center justify-center border active:bg-foreground/[0.14] ${
                            isAdded()
                              ? "bg-status-running-soft border-status-running/30"
                              : "bg-glass-pill border-glass-border hover:bg-foreground/[0.055]"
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
        </AppScroll>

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
        class="h-8 rounded-full px-4 hover:bg-foreground/[0.055] items-center justify-center transition-colors"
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
    if (!opened) showToast(`请手动在系统设置 → 隐私与安全性中开启「${label}」`);
  };

  return (
    <AppScroll class="w-full max-w-[600px]" contentClass="items-center gap-5 py-4 px-2">
      <StepHero
        title="系统授权与跨应用协作"
        detail="Computer Use 内置 cua-driver（仅授权给 Cairn 本身），屏幕感知与跨应用操作统一在此开启。"
      >
        <SystemIcon name="privacy" size={64} fallback="shield" />
      </StepHero>

      <View class="w-full rounded-2xl bg-onboard-card border border-onboard-divider overflow-hidden">
        <View class="flex-row items-center gap-3 px-4 py-3.5 border-b border-onboard-divider">
          <SystemIcon name="accessibility" size={36} fallback="accessibility" />
          <View class="flex-1 gap-0.5">
            <Text class="text-[14.5px] font-semibold text-foreground">辅助功能（Accessibility）</Text>
            <Text class="text-[12.5px] text-muted-foreground">读取前台窗口元素树并执行精准点击与输入</Text>
          </View>
          <If when={perms().accessibility}>
            <StatusBadge label="已授权" tone="running" />
          </If>
          <If when={!perms().accessibility}>
            <MacButton
              onPress={() => void grantPane("accessibility", "辅助功能")}
              label="前往授权"
            />
          </If>
        </View>

        <View class="flex-row items-center gap-3 px-4 py-3.5 border-b border-onboard-divider">
          <SystemIcon name="screenshot" size={36} fallback="eye" />
          <View class="flex-1 gap-0.5">
            <Text class="text-[14.5px] font-semibold text-foreground">屏幕录制（Screen Recording）</Text>
            <Text class="text-[12.5px] text-muted-foreground">截取窗口画面用于视觉验证与屏幕感知</Text>
          </View>
          <If when={perms().screenRecording}>
            <StatusBadge label="已授权" tone="running" />
          </If>
          <If when={!perms().screenRecording}>
            <MacButton
              onPress={() => void grantPane("screen", "屏幕录制")}
              label="前往授权"
            />
          </If>
        </View>

        <View class="flex-row items-center gap-3 px-4 py-3.5 border-b border-onboard-divider">
          <SystemIcon name="notifications" size={36} fallback="bell" />
          <View class="flex-1 gap-0.5">
            <Text class="text-[14.5px] font-semibold text-foreground">系统通知（Notifications）</Text>
            <Text class="text-[12.5px] text-muted-foreground">Worker 完成或需要你拍板时第一时间提醒</Text>
          </View>
          <MacButton
            onPress={() => void grantPane("notifications", "通知")}
            label="去设置"
          />
        </View>

        <View class="flex-row items-center gap-3 px-4 py-3.5 border-b border-onboard-divider">
          <View
            class="h-9 w-9 shrink-0 items-center justify-center overflow-hidden rounded-[9px] border-[0.5px] border-hairline bg-white"
            style={{ borderCurve: "continuous" }}
          >
            <Image src={cuaDriverIcon} style={{ width: 35, height: 35 }} />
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
          <SystemIcon name="safari" size={36} fallback="globe" />
          <View class="flex-1 gap-0.5">
            <Text class="text-[14.5px] font-semibold text-foreground">浏览器控制（内置浏览器 / Browser MCP）</Text>
            <Text class="text-[12.5px] text-muted-foreground">让 Coordinator 和 Worker 直接操作浏览器标签页，按需接管登录</Text>
          </View>
          <MacButton
            onPress={() => openSettings("machines")}
            label="查看状态"
          />
        </View>
      </View>

      <Button
        testID="onboard-recheck-perms-btn"
        onPress={() => void refreshMacPerms()}
        class={`h-8 rounded-lg px-3.5 flex-row items-center gap-1.5 border border-glass-border bg-glass-surface ${FILL.idle} active:bg-foreground/[0.14]`}
      >
        <Icon name="refresh" size={15} tone="muted" />
        <Text class="text-[13px] font-medium text-foreground">
          {macPermsChecking() ? "检测中…" : "重新检测系统授权"}
        </Text>
      </Button>
    </AppScroll>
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
        <View class={`rounded-2xl border border-glass-border bg-onboard-card overflow-hidden ${ELEVATION.card}`}>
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
              class={`${surfaceShellClass("capsule")} items-center justify-center ${FILL.idle} active:bg-foreground/[0.14]`}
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
          <Button
            testID="onboard-next-btn"
            onPress={goNext}
            style={glassCapsuleStyle}
            class={`h-10 flex-row items-center gap-2 ${surfaceShellClass("capsule")} px-5 ${FILL.idle} active:bg-foreground/[0.14]`}
          >
            <Text class="text-[14px] font-medium text-foreground">{isLast() ? "进入 Cairn" : "继续"}</Text>
            <Icon name="return" size={15} tone="muted" />
          </Button>
        </View>
      </View>
    </View>
  );
}
