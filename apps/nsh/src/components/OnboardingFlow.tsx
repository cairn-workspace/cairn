import {
  cleanup,
  colorScheme,
  createMotion,
  Easing,
  effect,
  Image,
  type JSX,
  keymap,
  lifecycle,
  Scroll,
  signal,
  Text,
  token,
  untracked,
  View,
} from "nsh";
import { animateLayout } from "../lib/animate-layout";
import { t } from "../i18n";
import { Button, TitleBar } from "nsh/base";
import previewDark from "../../assets/preview-dark.png";
import previewLight from "../../assets/preview-light.png";
import { openMacPermissionPane } from "../api/cairn-client";
import {
  addApp,
  closeOnboarding,
  composioToolkits,
  connectingAppId,
  loadSettingsSection,
  notificationPermission,
  onboardingMandatoryUpdate,
  onboardingStep,
  openSettings,
  refreshNotificationPermission,
  relaunchIntoUpdate,
  setBackgroundNotifications,
  settingsCache,
  showToast,
} from "../store/app-store";
import { buildMcpDirectory, CATEGORY_LABELS, type DirectoryAppEntry } from "../lib/mcp-directory";
import { CuaDriverPermissionsCard, PermissionCardRow } from "../ui/cua-permissions-card";
import { StatusGlassPill } from "../ui/status-glass-pill";
import { AppBrandTile, BrandMark, Icon, SourceMark, SystemIcon } from "../ui/icons";
import { SearchField } from "../ui/search-field";
import { glassCapsuleStyle, MacButton, StatusBadge } from "../ui/primitives";
import { ComposioKeySheet, GithubCodeSheet } from "./AppsSection";
import { ProviderChoices } from "./ProviderChoices";
import { ELEVATION, FILL, surfaceShellClass } from "../ui/surface-tokens";
import { AppScroll } from "../ui/app-scroll";

const STEPS = ["models", "tools", "permissions", "preview"] as const;

function StepHero(props: { title: string; detail: string; children?: JSX.Element }) {
  return (
    <View class="items-center gap-5">
      <View class="h-[72px] flex-row items-center justify-center gap-3">{props.children}</View>
      <View class="items-center gap-1.5">
        <Text class="text-[38px] font-semibold text-foreground">{props.title}</Text>
        <Text class="text-[16.5px] text-muted-foreground text-center">{props.detail}</Text>
      </View>
    </View>
  );
}

function HeroTile(props: { children?: JSX.Element }) {
  return (
    <View
      class="h-[72px] w-[72px] items-center justify-center rounded-[18px] border-[0.5px] border-hairline bg-card"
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
    <AppScroll class="w-full max-h-full max-w-[720px]" contentClass="items-center gap-6 py-4 px-2">
      <StepHero title={t("onboarding.models.title")} detail={t("onboarding.models.detail")}>
        <Each of={HERO_MODELS} key={(id) => id}>
          {(id) => (
            <HeroTile>
              <SourceMark provider={id()} size={40} />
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
  const query = signal("");
  effect(() => {
    void loadSettingsSection("apps");
  });

  const connected = () => {
    const data = settingsCache().apps?.data;
    const list = Array.isArray(data) ? data : ((data as { connectors?: unknown[] } | undefined)?.connectors ?? []);
    return list.map((item, i) => {
      const r = item as Record<string, unknown>;
      return {
        id: String(r.id ?? i),
        catalogId: typeof r.catalogId === "string" ? r.catalogId : undefined,
        slug: String(r.slug ?? r.label ?? "").toLowerCase(),
        title: String(r.label ?? r.slug ?? "MCP"),
      };
    });
  };
  const connectedIds = () =>
    new Set(connected().flatMap((c) => [c.catalogId, c.slug].filter((v): v is string => Boolean(v))));
  const allItems = () =>
    buildMcpDirectory(connected(), { query: query().trim(), category: "all", composio: composioToolkits() });
  const visibleItems = () => {
    const list = allItems();
    return showAll() || query().trim().length > 0 ? list.slice(0, 36) : list.slice(0, 12);
  };
  const rowStarts = () => {
    const out: number[] = [];
    const total = visibleItems().length;
    for (let i = 0; i < total; i += 3) out.push(i);
    return out;
  };
  const fadeGradient = () => `linear-gradient(to bottom, transparent 0%, ${token("onboard-bg")} 92%)`;

  const toggleAll = () => {
    animateLayout("ease");
    showAll.update((v) => !v);
  };

  return (
    <AppScroll testID="onboarding-tools-step" class="w-full max-h-full max-w-[960px]" contentClass="items-center gap-4 py-4 px-2">
      <StepHero
        title={t("onboarding.tools.title")}
        detail={t("onboarding.tools.detail")}
      >
        <Each of={HERO_TOOLS} key={(id) => id}>
          {(id) => (
            <HeroTile>
              <BrandMark vendor={id()} size={40} />
            </HeroTile>
          )}
        </Each>
      </StepHero>

      <View class="w-full max-w-[480px]">
        <SearchField
          testID="onboard-tools-search"
          value={query()}
          onChange={(v) => query.set(v)}
          placeholder={t("onboarding.tools.searchPlaceholder")}
        />
      </View>

      <View class="w-full" style={{ position: "relative" }}>
        <AppScroll
          class="w-full"
          style={showAll() || query().trim().length > 0 ? { maxHeight: 340 } : undefined}
          contentClass={showAll() ? "gap-0 pb-10" : "gap-0"}
        >
          <If when={visibleItems().length === 0}>
            <View class="py-8 items-center">
              <Text class="text-[13px] text-muted-foreground">{t("onboarding.tools.empty")}</Text>
            </View>
          </If>
          <Each of={rowStarts()} key={(i) => String(i)}>
            {(start) => (
              <View class="flex-row gap-7 border-b border-onboard-divider py-3.5">
                <Each of={visibleItems().slice(start(), start() + 3)} key={(t) => `${t.source}:${t.id}`}>
                  {(tool) => {
                    const isAdded = () => connectedIds().has(tool().id) || connectedIds().has(tool().name.toLowerCase());
                    const busy = () => connectingAppId() === tool().id;
                    return (
                      <View class="flex-1 flex-row items-center gap-2.5 min-w-0">
                        <AppBrandTile slug={tool().id} name={tool().name} logoUrl={tool().logoUrl} size={38} />
                        <View class="flex-1 min-w-0">
                          <Text class="text-[15.5px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
                            {tool().name}
                          </Text>
                          <Text class="text-[13px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                            {tool().description || tool().categories.map((c) => CATEGORY_LABELS[c]).join(" · ")}
                          </Text>
                        </View>
                        <MacButton
                          testID={`mcp-add-${tool().id}`}
                          label={isAdded() ? t("onboarding.tools.added") : t("onboarding.tools.add")}
                          busy={busy()}
                          disabled={connectingAppId().length > 0 && !busy()}
                          onPress={() => {
                            if (isAdded()) {
                              openSettings("apps");
                              return;
                            }
                            void addApp(tool() as DirectoryAppEntry);
                          }}
                        />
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

      <If when={allItems().length > 12 && query().trim().length === 0}>
        <Button
          testID="mcp-show-all-btn"
          onPress={toggleAll}
          class="h-8 rounded-full px-4 hover:bg-foreground/[0.055] items-center justify-center transition-colors"
        >
          <Text class="text-[13.5px] font-medium text-muted-foreground">
            {showAll() ? t("onboarding.tools.collapse") : t("onboarding.tools.seeAll")}
          </Text>
        </Button>
      </If>

      <ComposioKeySheet />
      <GithubCodeSheet />
    </AppScroll>
  );
}

function PermissionsStep() {
  effect(() => {
    if (lifecycle() !== "active") return;
    untracked(() => {
      void refreshNotificationPermission();
    });
  });

  const asking = signal(false);
  const askForNotifications = async () => {
    if (notificationPermission() === "default" && !asking()) {
      asking.set(true);
      await setBackgroundNotifications(true).finally(() => asking.set(false));
    } else {
      const opened = await openMacPermissionPane("notifications");
      if (!opened) showToast(t("onboarding.permissions.notifyFallback"));
    }
  };

  return (
    <AppScroll class="w-full max-h-full max-w-[720px]" contentClass="items-center gap-5 py-4 px-2">
      <StepHero title={t("onboarding.permissions.title")} detail={t("onboarding.permissions.detail")}>
        <SystemIcon name="privacy" size={76} fallback="shield" />
      </StepHero>

      <CuaDriverPermissionsCard
        variant="onboarding"
        testIdPrefix="onboard"
        extraRows={
          <PermissionCardRow
            variant="onboarding"
            last
            icon={<SystemIcon name="notifications" size={36} fallback="bell" />}
            title={t("onboarding.permissions.notifyTitle")}
            detail={asking() ? t("onboarding.permissions.notifyAsking") : t("onboarding.permissions.notifyDetail")}
          >
            <If when={notificationPermission() === "granted"}>
              <StatusBadge label={t("onboarding.permissions.granted")} tone="running" />
            </If>
            <If when={notificationPermission() !== "granted"}>
              <MacButton testID="onboard-grant-notifications" onPress={() => void askForNotifications()} label={notificationPermission() === "default" && !asking() ? t("onboarding.permissions.allowNotify") : t("onboarding.permissions.openSettings")} />
            </If>
          </PermissionCardRow>
        }
      />
    </AppScroll>
  );
}

function PreviewStep() {
  return (
    <AppScroll class="w-full max-h-full max-w-[900px]" contentClass="items-center gap-6 pt-4 pb-10 px-10">
      <View class="items-center gap-1.5">
        <Text class="text-[38px] font-semibold text-foreground">{t("onboarding.done.title")}</Text>
        <Text class="text-[16.5px] text-muted-foreground text-center">
          {t("onboarding.done.detail")}
        </Text>
      </View>
      <View class={`overflow-hidden rounded-[14px] border border-onboard-divider ${ELEVATION.card}`}>
        <Image
          testID="onboard-preview"
          accessibilityLabel={t("onboarding.done.mainWindowLabel")}
          src={colorScheme() === "dark" ? previewDark : previewLight}
          style={{ width: 780, height: 500, objectFit: "cover" }}
        />
      </View>
    </AppScroll>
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
      <TitleBar class="h-12 w-full px-4 flex-row items-center justify-end">
        <If when={onboardingMandatoryUpdate()}>
          {(mandatory) => (
            <StatusGlassPill
              testID="onboarding-mandatory-update"
              preset="pill"
              tone="warn"
              loading={mandatory().installing}
              message={t("onboarding.mandatoryUpdate", { version: mandatory().version })}
              action={{
                testID: "onboarding-update-now",
                label: mandatory().installing ? t("onboarding.updating") : t("onboarding.updateNow"),
                disabled: mandatory().installing,
                onPress: () => void relaunchIntoUpdate(),
              }}
            />
          )}
        </If>
      </TitleBar>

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
              accessibilityLabel={t("onboarding.back")}
              onPress={goBack}
              style={{ ...glassCapsuleStyle, width: 44, height: 44 }}
              class={`${surfaceShellClass("capsule")} items-center justify-center ${FILL.idle} active:bg-foreground/[0.14]`}
            >
              <Icon name="arrow-left" size={20} tone="fg" />
            </Button>
          </If>
        </View>

        <View class="flex-row items-center gap-2">
          <Each of={STEPS} key={(s) => s}>
            {(s, idx) => (
              <Button
                accessibilityLabel={t("onboarding.jumpToStep", { step: idx() + 1 })}
                onPress={() => jumpTo(idx())}
                class="py-2"
              >
                <View
                  class={`h-1 rounded-full transition-all motion-reduce:transition-none ${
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
            class={`h-11 flex-row items-center gap-2 ${surfaceShellClass("capsule")} px-5 ${FILL.idle} active:bg-foreground/[0.14]`}
          >
            <Text class="text-[15px] font-medium text-foreground">{isLast() ? t("onboarding.enterCairn") : t("onboarding.continue")}</Text>
            <Icon name="return" size={18} tone="muted" />
          </Button>
        </View>
      </View>
    </View>
  );
}
