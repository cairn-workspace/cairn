import { Text, View } from "nsh";
import { t } from "../../i18n";
import { bootstrapData, hostConfig, settingsCache } from "../../store/app-store";
import { AppScroll } from "../../ui/app-scroll";
import { CairnMark, Icon } from "../../ui/icons";
import { StatusBadge } from "../../ui/primitives";
import { ONBOARDING_HERO_RING_SHADOW } from "../../ui/surface-tokens";
import { TYPE } from "../../ui/typography-tokens";

export function OnboardingStartStep() {
  const host = () => hostConfig();
  const isLocalHost = () => !host() || host()?.source === "this-computer";
  const hostDetail = () =>
    isLocalHost() ? t("onboarding.start.hostLocal") : (host()?.url ?? t("onboarding.start.hostRemote"));
  const connectedAppsCount = () => {
    const data = settingsCache().apps?.data;
    const list = Array.isArray(data) ? data : ((data as { connectors?: unknown[] } | undefined)?.connectors ?? []);
    return list.length;
  };
  const machinesOnline = () => (bootstrapData()?.machines ?? []).filter((m) => m.online).length;

  return (
    <AppScroll testID="onboarding-start-step" class="w-full max-h-full max-w-[640px]" contentClass="items-center gap-6 py-4 px-2">
      <View class="items-center gap-4">
        <View class="h-[88px] w-[88px] items-center justify-center rounded-full border-[0.5px] border-hairline bg-foreground/[0.035]" style={{ boxShadow: ONBOARDING_HERO_RING_SHADOW }}>
          <View class="h-[68px] w-[68px] items-center justify-center rounded-full bg-card border-[0.5px] border-hairline">
            <CairnMark size={38} tone="fg" />
          </View>
        </View>
        <View class="items-center gap-1.5">
          <Text class={`${TYPE.heroDisplay} text-foreground`}>{t("onboarding.start.title")}</Text>
          <Text class={`${TYPE.sheetTitle} text-muted-foreground text-center`}>{t("onboarding.start.detail")}</Text>
        </View>
      </View>

      <View class="w-full rounded-2xl bg-onboard-card border border-onboard-divider overflow-hidden">
        <View class="flex-row items-center gap-3 px-4 py-3.5 border-b border-onboard-divider">
          <View class="h-9 w-9 shrink-0 items-center justify-center rounded-[10px] border-[0.5px] border-hairline bg-card">
            <Icon name="server" size={18} tone="fg" />
          </View>
          <View class="flex-1 min-w-0 gap-0.5">
            <Text class="text-[15px] font-semibold text-foreground" style={{ numberOfLines: 1 }}>
              {t("onboarding.start.hostLabel")}
            </Text>
            <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
              {hostDetail()}
            </Text>
          </View>
          <StatusBadge label={t("onboarding.start.readyBadge")} tone="running" />
        </View>

        <View class="flex-row items-center gap-3 px-4 py-3.5 border-b border-onboard-divider">
          <View class="h-9 w-9 shrink-0 items-center justify-center rounded-[10px] border-[0.5px] border-hairline bg-card">
            <Icon name="monitor" size={18} tone="fg" />
          </View>
          <View class="flex-1 min-w-0 gap-0.5">
            <Text class="text-[15px] font-semibold text-foreground" style={{ numberOfLines: 1 }}>
              {t("onboarding.start.devicesLabel")}
            </Text>
            <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
              {machinesOnline() > 0
                ? t("onboarding.start.devicesOnline", { count: machinesOnline() })
                : t("onboarding.start.devicesLater")}
            </Text>
          </View>
          <StatusBadge
            label={machinesOnline() > 0 ? t("onboarding.start.readyBadge") : t("onboarding.start.optionalBadge")}
            tone={machinesOnline() > 0 ? "running" : "neutral"}
          />
        </View>

        <View class="flex-row items-center gap-3 px-4 py-3.5">
          <View class="h-9 w-9 shrink-0 items-center justify-center rounded-[10px] border-[0.5px] border-hairline bg-card">
            <Icon name="plug" size={18} tone="fg" />
          </View>
          <View class="flex-1 min-w-0 gap-0.5">
            <Text class="text-[15px] font-semibold text-foreground" style={{ numberOfLines: 1 }}>
              {t("onboarding.start.toolsLabel")}
            </Text>
            <Text class="text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
              {connectedAppsCount() > 0
                ? t("onboarding.start.toolsConnected", { count: connectedAppsCount() })
                : t("onboarding.start.toolsLater")}
            </Text>
          </View>
          <StatusBadge
            label={connectedAppsCount() > 0 ? t("onboarding.start.readyBadge") : t("onboarding.start.optionalBadge")}
            tone={connectedAppsCount() > 0 ? "running" : "neutral"}
          />
        </View>
      </View>
    </AppScroll>
  );
}
