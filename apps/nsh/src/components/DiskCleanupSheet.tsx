import { signal, Text, View } from "nsh";
import { Button, Checkbox } from "nsh/base";
import { cleanMachineDisk } from "../api/disk-cleanup";
import type { CleanupGroup } from "../api/types";
import { t, type I18nKey } from "../i18n";
import type { DiskNotice } from "../lib/disk-notice";
import { deviceName, nbUnit } from "../lib/format";
import { bootstrapData, hostConfig, openMachineSettings, refreshBootstrapQuiet, showToast } from "../store/app-store";
import { DiskGauge, Icon } from "../ui/icons";
import { FormSheet, SheetCard, SheetRow } from "../ui/settings-parts";

const GROUPS: Record<CleanupGroup["id"], { labelKey: I18nKey; hintKey: I18nKey; picked: boolean }> = {
  worktrees: { labelKey: "diskCleanup.worktrees.label", hintKey: "diskCleanup.worktrees.hint", picked: true },
  caches: { labelKey: "diskCleanup.caches.label", hintKey: "diskCleanup.caches.hint", picked: true },
  logs: { labelKey: "diskCleanup.logs.label", hintKey: "diskCleanup.logs.hint", picked: false },
};

export const formatReclaimed = (mb: number): string => (mb >= 1024 ? nbUnit((mb / 1024).toFixed(1), "GB") : nbUnit(Math.round(mb), "MB"));

export function DiskCleanupSheet(props: { open: boolean; notice: DiskNotice; onClose: () => void }) {
  const choice = signal<Partial<Record<CleanupGroup["id"], boolean>>>({});
  const busy = signal(false);
  const failure = signal<string | null>(null);
  const groups = () => (props.notice.machine.capabilities?.cleanup ?? []).filter((group) => GROUPS[group.id]);
  const picked = (id: CleanupGroup["id"]) => choice()[id] ?? GROUPS[id].picked;
  const chosen = () => groups().filter((group) => picked(group.id));
  const totalMb = () => chosen().reduce((sum, group) => sum + group.sizeMb, 0);
  const toggle = (id: CleanupGroup["id"]) => {
    failure.set(null);
    choice.update((all) => ({ ...all, [id]: !picked(id) }));
  };
  const close = () => {
    failure.set(null);
    props.onClose();
  };

  const clean = async () => {
    const host = hostConfig();
    const teamId = bootstrapData()?.teamId;
    const { machine } = props.notice;
    if (busy() || totalMb() <= 0 || !host || !teamId) return;
    failure.set(null);
    busy.set(true);
    try {
      const { freedMb } = await cleanMachineDisk(host, teamId, machine.id, chosen().map((group) => group.id));
      showToast(t("diskCleanup.toastFreed", { machine: deviceName(machine), amount: formatReclaimed(freedMb) }), { tone: "ok" });
      close();
      await refreshBootstrapQuiet();
    } catch (err) {
      failure.set(t("diskCleanup.toastFailed", { message: err instanceof Error ? err.message : String(err) }));
    } finally {
      busy.set(false);
    }
  };

  return (
    <FormSheet
      testID="disk-cleanup-sheet"
      open={props.open}
      title={t("diskCleanup.title")}
      width={440}
      glass
      icon={
        <View class="relative h-7 w-10 items-center justify-end pb-0.5">
          <View style={{ position: "absolute", top: 0, left: 0 }}>
            <DiskGauge percent={props.notice.usedPercent} tone={props.notice.level === "critical" ? "error" : "waiting"} />
          </View>
          <Text class="font-mono text-[10px] font-medium text-foreground" style={{ fontVariant: ["tabular-nums"] }}>{`${props.notice.usedPercent}%`}</Text>
        </View>
      }
      onClose={close}
      footer={
        <Text testID="disk-cleanup-total" class="text-[12px] text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>
          {totalMb() > 0 ? t("diskCleanup.estimate", { amount: formatReclaimed(totalMb()) }) : t("diskCleanup.selectPrompt")}
        </Text>
      }
      confirm={busy() ? t("diskCleanup.confirmBusy") : t("diskCleanup.confirm")}
      busy={busy()}
      disabled={totalMb() <= 0}
      error={failure()}
      onDismissError={() => failure.set(null)}
      onConfirm={() => void clean()}
    >
      <View class="gap-3.5">
        <Button
          testID="disk-cleanup-machine"
          accessibilityLabel={t("diskCleanup.viewMachine", { machine: deviceName(props.notice.machine) })}
          disabled={busy()}
          onPress={() => {
            props.onClose();
            openMachineSettings(props.notice.machine.id);
          }}
          class="-mx-1.5 h-6 flex-row items-center gap-1.5 self-start rounded-[7px] px-1.5 hover:bg-foreground/[0.055] active:bg-foreground/[0.1]"
        >
          <Icon name="monitor" size={12} tone="muted" />
          <Text class="text-[13px] text-muted-foreground">
            {`${deviceName(props.notice.machine)} · ${props.notice.title}`}
          </Text>
          <Icon name="chevron-right" size={12} tone="muted" />
        </Button>
        <SheetCard>
          <Each of={groups()} key={(group) => group.id}>
            {(group) => (
              <SheetRow label={t(GROUPS[group().id].labelKey)} hint={t(GROUPS[group().id].hintKey)}>
                <View class="flex-row items-center gap-2.5 shrink-0">
                  <Text class="font-mono text-[12px] text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>
                    {formatReclaimed(group().sizeMb)}
                  </Text>
                  <Checkbox
                    testID={`disk-cleanup-${group().id}`}
                    accessibilityLabel={t(GROUPS[group().id].labelKey)}
                    checked={picked(group().id)}
                    onChange={() => toggle(group().id)}
                    class="p-0"
                  >
                    <View
                      class={`h-4 w-4 items-center justify-center rounded-[5px] ${
                        picked(group().id) ? "bg-primary" : "border border-foreground/[0.28]"
                      }`}
                    >
                      <If when={picked(group().id)}>
                        <Icon name="check" size={12} tone="primary-fg" />
                      </If>
                    </View>
                  </Checkbox>
                </View>
              </SheetRow>
            )}
          </Each>
        </SheetCard>
      </View>
    </FormSheet>
  );
}
