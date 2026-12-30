import { signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../../i18n";
import { deviceName } from "../../lib/format";
import { type DiskNotice, diskNotice } from "../../lib/disk-notice";
import { bootstrapData, openMachineSettings } from "../../store/app-store";
import { FloatingSurface } from "../../ui/floating-primitives";
import { DiskGauge, Icon } from "../../ui/icons";
import { MacButton } from "../../ui/primitives";
import { DiskCleanupSheet } from "./DiskCleanupSheet";

const dismissed = signal<string | null>(null);
const cleanupOpen = signal(false);
const cleanable = (notice: DiskNotice) => Boolean(notice.machine.capabilities?.cleanup?.length);
const keyOf = (notice: DiskNotice) => `${notice.machine.id}:${notice.level}`;

export function DiskCard() {
  const notice = () => {
    const now = diskNotice(bootstrapData()?.machines ?? []);
    if (!now) return null;
    return keyOf(now) !== dismissed() ? now : null;
  };
  return (
    <If when={notice()}>
      {(now) => (
        <View class="group px-2 pt-1">
          <FloatingSurface preset="notice" testID="disk-card" class="relative flex-row items-center gap-2 px-2 py-2.5">
            <View class="min-w-0 flex-1 gap-1">
              <View class="relative h-8 w-12 items-center justify-end pb-1">
                <View style={{ position: "absolute", top: 0, left: 1 }}>
                  <DiskGauge percent={now().usedPercent} tone={now().level === "critical" ? "error" : "waiting"} />
                </View>
                <Text class="font-mono text-[11px] font-medium text-foreground" style={{ fontVariant: ["tabular-nums"] }}>{`${now().usedPercent}%`}</Text>
              </View>
              <View>
                <Text class="text-[12px] font-medium leading-[15px] text-foreground" style={{ numberOfLines: 2 }}>
                  {now().title}
                </Text>
                <View class="flex-row items-center gap-1">
                  <View testID="disk-card-machine">
                    <Icon name="monitor" size={12} tone="muted" />
                  </View>
                  <Text class="min-w-0 shrink text-[12px] leading-[15px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                    {deviceName(now().machine)}
                  </Text>
                </View>
              </View>
            </View>
            <MacButton testID="disk-card-open" label={cleanable(now()) ? t("diskCard.cleanup") : t("diskCard.view")} class="h-[22px] rounded-full px-2.5 text-[12px]" onPress={() => (cleanable(now()) ? cleanupOpen.set(true) : openMachineSettings(now().machine.id))} />
            <Button
              testID="disk-card-close"
              accessibilityLabel={t("diskCard.dismiss")}
              onPress={() => dismissed.set(keyOf(now()))}
              style={{ position: "absolute", top: 5, right: 5 }}
              class="h-5 w-5 items-center justify-center rounded-full opacity-0 group-hover:opacity-100 focus-visible:opacity-100 hover:bg-foreground/[0.055] active:bg-foreground/[0.14]"
            >
              <Icon name="close" size={12} tone="muted" />
            </Button>
          </FloatingSurface>
          <DiskCleanupSheet
            open={cleanupOpen()}
            notice={now()}
            onClose={() => cleanupOpen.set(false)}
          />
        </View>
      )}
    </If>
  );
}
