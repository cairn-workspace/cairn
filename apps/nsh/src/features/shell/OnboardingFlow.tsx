import { barTop, footRoom, isPhone } from "../../lib/phone";
import {
  cleanup,
  createMotion,
  Easing,
  effect,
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
import { animateLayout } from "../../lib/animate-layout";
import { t } from "../../i18n";
import { Button, TitleBar } from "nsh/base";
import { openMacPermissionPane } from "../../api/cairn-client";
import {
  addApp,
  cancelGithubAuth,
  closeOnboarding,
  composioToolkits,
  connectingAppId,
  loadSettingsSection,
  needsPairing,
  notificationPermission,
  onboardingMandatoryUpdate,
  onboardingStep,
  openSettings,
  organizingTopModels,
  pickableModelGroups,
  refreshNotificationPermission,
  relaunchIntoUpdate,
  setBackgroundNotifications,
  settingsCache,
  triggerOrganizeFavoriteModels,
} from "../../store/app-store";
import { useFallibleAction } from "../../ui/fallible-action";
import { InlineErrorSlot } from "../../ui/feedback";
import { buildMcpDirectory, CATEGORY_LABELS, type DirectoryAppEntry } from "../../lib/mcp-directory";
import { CuaDriverPermissionsCard, PermissionCardRow } from "../../ui/cua-permissions-card";
import { NoticePill } from "../../ui/notice-pill";
import { AppBrandTile, BrandMark, Icon, SourceMark, SystemIcon } from "../../ui/icons";
import { SearchField } from "../../ui/search-field";
import { GlassFill } from "../../ui/glass-fill";
import { glassCapsuleStyle, MacButton, StatusBadge } from "../../ui/primitives";
import { getOnboardingSteps } from "../../lib/onboarding-steps";
import { ComposioKeySheet, GithubCodeSheet } from "../settings/AppsSection";
import { OnboardingStartStep } from "./OnboardingStartStep";
import { PairingContent } from "./PairingView";
import { ProviderChoices } from "../settings/ProviderChoices";
import {
  ATTACHMENT_CARD_SHADOW,
  FILL,
  ONBOARDING_HERO_BADGE_SHADOW,
  ONBOARDING_HERO_RING_SHADOW,
  surfaceShellClass,
} from "../../ui/surface-tokens";
import { AppScroll } from "../../ui/app-scroll";
import { TYPE } from "../../ui/typography-tokens";

const STEPS = getOnboardingSteps(isPhone);
const TOOLS_PER_ROW = isPhone ? 1 : 3;
const TOOLS_AT_FIRST = isPhone ? 6 : 12;
const SIDE = isPhone ? "flex-1" : "w-40";

const MODEL_FAN_POSES = [
  { rotate: "-6deg", translateY: 7, scale: 0.94, zIndex: 1 },
  { rotate: "-2deg", translateY: 0, scale: 1.02, zIndex: 3 },
  { rotate: "2deg", translateY: -1, scale: 1.02, zIndex: 2 },
  { rotate: "6deg", translateY: 8, scale: 0.94, zIndex: 1 },
] as const;

const TOOL_CHAIN_OFFSETS = [-4, 4, -4, 4] as const;

function StepHero(props: { title: string; detail: string; compact?: boolean; children?: JSX.Element }) {
  return (
    <View class={props.compact ? "items-center gap-3" : "items-center gap-4"}>
      <View class={props.compact ? "h-[82px] flex-row items-center justify-center" : "h-[84px] flex-row items-center justify-center"}>
        {props.children}
      </View>
      <View class={props.compact ? "items-center gap-1" : "items-center gap-1.5"}>
        <Text class={`${props.compact ? TYPE.heroCompact : TYPE.heroDisplay} text-foreground`}>
          {props.title}
        </Text>
        <Text class={props.compact ? "text-[15px] text-muted-foreground text-center" : `${TYPE.sheetTitle} text-muted-foreground text-center`}>
          {props.detail}
        </Text>
      </View>
    </View>
  );
}

const HERO_MODELS = ["claude", "codex", "antigravity", "deepseek"] as const;
const HERO_TOOLS = ["github", "slack", "notion", "linear"] as const;

function ModelsStep() {
  return (
    <AppScroll class="w-full max-h-full max-w-[720px]" contentClass="items-center gap-3 py-1.5 px-2">
      <StepHero compact title={t("onboarding.models.title")} detail={t("onboarding.models.detail")}>
        <View class="flex-row items-center justify-center">
          <Each of={HERO_MODELS} key={(id) => id}>
            {(id, index) => {
              const pose = () => MODEL_FAN_POSES[index()] ?? MODEL_FAN_POSES[0];
              return (
                <View
                  class="h-[64px] w-[64px] items-center justify-center rounded-[16px] border-[0.5px] border-hairline bg-card"
                  style={{
                    borderCurve: "continuous",
                    marginLeft: index() === 0 ? 0 : -6,
                    zIndex: pose().zIndex,
                    boxShadow: ATTACHMENT_CARD_SHADOW,
                    transform: [
                      { translateY: pose().translateY },
                      { rotate: pose().rotate },
                      { scale: pose().scale },
                    ],
                  }}
                >
                  <SourceMark provider={id()} size={36} />
                </View>
              );
            }}
          </Each>
        </View>
      </StepHero>
      <View class="w-full">
        <ProviderChoices window="main" />
      </View>
      <If when={pickableModelGroups().length > 0}>
        <View
          testID="onboarding-organize-card"
          class="w-full flex-row items-center justify-between gap-3 rounded-[12px] border-[0.5px] border-hairline bg-card px-3.5 py-2.5"
          style={{ borderCurve: "continuous" }}
        >
          <View class="min-w-0 flex-1 flex-row items-center gap-2.5">
            <View class="h-7 w-7 shrink-0 items-center justify-center rounded-[8px] bg-foreground/[0.06]">
              <Icon name="sparkles" size={14} tone="fg" />
            </View>
            <View class="min-w-0 flex-1 gap-0.5">
              <Text class="text-[13px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
                {t("onboarding.models.organizeTitle")}
              </Text>
              <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                {t("onboarding.models.organizeDetail")}
              </Text>
            </View>
          </View>
          <MacButton
            testID="onboarding-organize-favorites"
            busy={organizingTopModels()}
            disabled={organizingTopModels()}
            label={organizingTopModels() ? t("onboarding.models.organizing") : t("onboarding.models.organizeCta")}
            onPress={() => void triggerOrganizeFavoriteModels()}
          />
        </View>
      </If>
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
    return showAll() || query().trim().length > 0 ? list.slice(0, 36) : list.slice(0, TOOLS_AT_FIRST);
  };
  const rowStarts = () => {
    const out: number[] = [];
    const total = visibleItems().length;
    for (let i = 0; i < total; i += TOOLS_PER_ROW) out.push(i);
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
        <View class="relative flex-row items-center justify-center gap-4 px-3">
          <View
            class="absolute left-6 right-6 h-px bg-foreground/[0.14]"
            style={{ pointerEvents: "none" }}
          />
          <Each of={HERO_TOOLS} key={(id) => id}>
            {(id, index) => (
              <View
                class="h-[58px] w-[58px] items-center justify-center rounded-full border-[0.5px] border-hairline bg-card"
                style={{
                  boxShadow: ONBOARDING_HERO_BADGE_SHADOW,
                  transform: [{ translateY: TOOL_CHAIN_OFFSETS[index()] ?? 0 }],
                }}
              >
                <BrandMark vendor={id()} size={30} />
              </View>
            )}
          </Each>
        </View>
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
                <Each of={visibleItems().slice(start(), start() + TOOLS_PER_ROW)} key={(t) => `${t.source}:${t.id}`}>
                  {(tool) => {
                    const isAdded = () => connectedIds().has(tool().id) || connectedIds().has(tool().name.toLowerCase());
                    const busy = () => connectingAppId() === tool().id;
                    return (
                      <View class="flex-1 flex-row items-center gap-2.5 min-w-0">
                        <AppBrandTile slug={tool().id} name={tool().name} logoUrl={tool().logoUrl} size={38} />
                        <View class="flex-1 min-w-0">
                          <Text class="text-[15px] font-medium text-foreground" style={{ numberOfLines: 1 }}>
                            {tool().name}
                          </Text>
                          <Text class="text-[13px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                            {tool().description || tool().categories.map((c) => CATEGORY_LABELS[c]).join(" · ")}
                          </Text>
                        </View>
                        <View class="flex-row items-center gap-1.5">
                          <If when={busy() && tool().id === "github"}>
                            <MacButton
                              testID={`mcp-cancel-${tool().id}`}
                              label={t("githubRepo.cancel")}
                              onPress={cancelGithubAuth}
                            />
                          </If>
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

      <If when={allItems().length > TOOLS_AT_FIRST && query().trim().length === 0}>
        <Button
          testID="mcp-show-all-btn"
          onPress={toggleAll}
          class="h-8 rounded-full px-4 hover:bg-foreground/[0.055] items-center justify-center transition-colors"
        >
          <Text class="text-[13px] font-medium text-muted-foreground">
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

  const notifyAction = useFallibleAction<"notify">();
  const askForNotifications = async () => {
    if (notifyAction.pending()) return;
    if (notificationPermission() === "default") {
      await notifyAction.run(
        async () => {
          await setBackgroundNotifications(true);
          if (notificationPermission() === "denied" || notificationPermission() === "unavailable") {
            return { ok: false, error: t("onboarding.permissions.notifyFallback") };
          }
          return { ok: true };
        },
        { key: "notify", fallbackError: t("onboarding.permissions.notifyFallback") },
      );
    } else {
      await notifyAction.run(
        async () => {
          const opened = await openMacPermissionPane("notifications");
          return opened ? { ok: true } : { ok: false, error: t("onboarding.permissions.notifyFallback") };
        },
        { key: "notify", fallbackError: t("onboarding.permissions.notifyFallback") },
      );
    }
  };

  return (
    <AppScroll class="w-full max-h-full max-w-[720px]" contentClass="items-center gap-5 py-4 px-2">
      <StepHero title={t("onboarding.permissions.title")} detail={t("onboarding.permissions.detail")}>
        <View
          class="h-[88px] w-[88px] items-center justify-center rounded-full border-[0.5px] border-hairline bg-foreground/[0.035]"
          style={{ boxShadow: ONBOARDING_HERO_RING_SHADOW }}
        >
          <View class="h-[68px] w-[68px] items-center justify-center rounded-full bg-card border-[0.5px] border-hairline">
            <SystemIcon name="privacy" size={48} fallback="shield" />
          </View>
        </View>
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
            detail={notifyAction.pending() ? t("onboarding.permissions.notifyAsking") : t("onboarding.permissions.notifyDetail")}
          >
            <If when={notificationPermission() === "granted"}>
              <StatusBadge label={t("onboarding.permissions.granted")} tone="running" />
            </If>
            <If when={notificationPermission() !== "granted"}>
              <MacButton testID="onboard-grant-notifications" disabled={notifyAction.pending()} onPress={() => void askForNotifications()} label={notificationPermission() === "default" && !notifyAction.pending() ? t("onboarding.permissions.allowNotify") : t("onboarding.permissions.openSettings")} />
            </If>
          </PermissionCardRow>
        }
      />
      <InlineErrorSlot
        testID="onboard-notify-error"
        compact
        message={notifyAction.error()}
        onRetry={() => void askForNotifications()}
        onDismiss={() => notifyAction.clearError()}
      />
    </AppScroll>
  );
}

export function OnboardingFlow() {
  const pairingMode = () => !isPhone && needsPairing();
  const onServerPage = signal(false);
  const step = () => (pairingMode() ? 0 : onboardingStep());
  const activeStepId = () => STEPS[step()] ?? STEPS[0];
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
    if (pairingMode()) return;
    const clamped = Math.max(0, Math.min(STEPS.length - 1, target));
    if (clamped === step()) return;
    onboardingStep.set(clamped);
  };

  const goNext = () => {
    if (pairingMode()) return;
    if (isLast()) {
      closeOnboarding(true);
      return;
    }
    jumpTo(step() + 1);
  };

  const goBack = () => {
    if (pairingMode()) return;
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
    <View
      testID={pairingMode() ? "pairing-view" : "onboarding-overlay"}
      class={`flex-1 ${activeStepId() === "welcome" && onServerPage() ? "bg-background" : "bg-onboard-bg"}`}
    >
      <If
        when={isPhone}
        else={
          <TitleBar class="h-12 w-full px-4 flex-row items-center justify-end">
            <If when={pairingMode() ? null : onboardingMandatoryUpdate()}>
              {(mandatory) => (
                <NoticePill
                  testID="onboarding-mandatory-update"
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
        }
      >
        <View style={{ height: barTop() }} />
      </If>

      <View
        class={`flex-1 items-center justify-center ${pairingMode() ? "" : isPhone ? "pb-4 px-3" : "pb-4 px-8"}`}
        style={stageMotion.style}
      >
        <If when={activeStepId() === "welcome"}>
          <PairingContent
            connected={!pairingMode()}
            onContinue={() => jumpTo(1)}
            onServerPageChange={(v) => onServerPage.set(v)}
          />
        </If>
        <If when={activeStepId() === "models"}>
          <ModelsStep />
        </If>
        <If when={activeStepId() === "tools"}>
          <ToolsStep />
        </If>
        <If when={activeStepId() === "permissions"}>
          <PermissionsStep />
        </If>
        <If when={activeStepId() === "start"}>
          <OnboardingStartStep />
        </If>
      </View>

      <If when={!pairingMode()}>
        <View class={`h-20 flex-row items-center justify-between ${isPhone ? "px-4" : "px-7"}`} style={{ marginBottom: footRoom() }}>
          <View class={`${SIDE} items-start`}>
            <If when={!isFirst()}>
              <Button
                testID="onboard-back-btn"
                accessibilityLabel={t("onboarding.back")}
                onPress={goBack}
                style={{ ...glassCapsuleStyle, width: 44, height: 44 }}
                class={`group ${surfaceShellClass("capsule")} items-center justify-center ${FILL.idle} active:bg-foreground/[0.14]`}
              >
                <GlassFill corner={999} pressable />
                <Icon name="arrow-left" size={20} tone="fg" />
              </Button>
            </If>
          </View>

          <View class="flex-row items-center gap-2">
            <Each of={STEPS} key={(s) => s}>
              {(s, idx) => (
                <Button
                  testID={`onboard-step-dot-${idx()}`}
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

          <View class={`${SIDE} items-end`}>
            <Button
              testID="onboard-next-btn"
              onPress={goNext}
              style={glassCapsuleStyle}
              class={`group h-11 flex-row items-center gap-2 ${surfaceShellClass("capsule")} px-5 ${FILL.idle} active:bg-foreground/[0.14]`}
            >
              <GlassFill corner={999} pressable />
              <Text class="text-[15px] font-medium text-foreground">{isLast() ? t("onboarding.enterCairn") : t("onboarding.continue")}</Text>
              <If when={!isPhone}>
                <Icon name="return" size={18} tone="muted" />
              </If>
            </Button>
          </View>
        </View>
      </If>
    </View>
  );
}
