import { signal, Text, View } from "nsh";
import { Button, Checkbox } from "nsh/base";
import { cleanMachineDisk } from "../api/disk-cleanup";
import type { CleanupGroup } from "../api/types";
import type { DiskNotice } from "../lib/disk-notice";
import { deviceName } from "../lib/format";
import { bootstrapData, hostConfig, openMachineSettings, refreshBootstrapQuiet, showToast } from "../store/app-store";
import { DiskGauge, Icon } from "../ui/icons";
import { FormSheet, SheetCard, SheetRow } from "../ui/settings-parts";

const GROUPS: Record<CleanupGroup["id"], { label: string; hint: string; picked: boolean }> = {
  worktrees: { label: "已结束的任务工作树", hint: "任务已合并，目录里没有未提交的改动", picked: true },
  caches: { label: "构建与依赖缓存", hint: "下次构建会自动重建，第一次会慢一些", picked: true },
  logs: { label: "历史运行日志", hint: "超过 14 天的任务输出和截图", picked: false },
};

export const formatReclaimed = (mb: number): string => (mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`);

export function DiskCleanupSheet(props: { open: boolean; notice: DiskNotice; onClose: () => void }) {
  const choice = signal<Partial<Record<CleanupGroup["id"], boolean>>>({});
  const busy = signal(false);
  const groups = () => (props.notice.machine.capabilities?.cleanup ?? []).filter((group) => GROUPS[group.id]);
  const picked = (id: CleanupGroup["id"]) => choice()[id] ?? GROUPS[id].picked;
  const chosen = () => groups().filter((group) => picked(group.id));
  const totalMb = () => chosen().reduce((sum, group) => sum + group.sizeMb, 0);
  const toggle = (id: CleanupGroup["id"]) => choice.update((all) => ({ ...all, [id]: !picked(id) }));

  const clean = async () => {
    const host = hostConfig();
    const teamId = bootstrapData()?.teamId;
    const { machine } = props.notice;
    if (busy() || totalMb() <= 0 || !host || !teamId) return;
    busy.set(true);
    try {
      const { freedMb } = await cleanMachineDisk(host, teamId, machine.id, chosen().map((group) => group.id));
      showToast(`已在 ${deviceName(machine)} 释放 ${formatReclaimed(freedMb)}`, { tone: "ok" });
      props.onClose();
      await refreshBootstrapQuiet();
    } catch (err) {
      showToast(`没有清理：${err instanceof Error ? err.message : String(err)}`, { tone: "error" });
    } finally {
      busy.set(false);
    }
  };

  return (
    <FormSheet
      testID="disk-cleanup-sheet"
      open={props.open}
      title="清理空间"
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
      onClose={props.onClose}
      footer={
        <Text testID="disk-cleanup-total" class="text-[12px] text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>
          {totalMb() > 0 ? `预计释放 ${formatReclaimed(totalMb())}` : "请先选择要清理的项目"}
        </Text>
      }
      confirm={busy() ? "正在清理…" : "清理所选"}
      busy={busy()}
      disabled={totalMb() <= 0}
      onConfirm={() => void clean()}
    >
      <View class="gap-3.5">
        <Button
          testID="disk-cleanup-machine"
          accessibilityLabel={`查看 ${deviceName(props.notice.machine)}`}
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
              <SheetRow label={GROUPS[group().id].label} hint={GROUPS[group().id].hint}>
                <View class="flex-row items-center gap-2.5 shrink-0">
                  <Text class="font-mono text-[12px] text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>
                    {formatReclaimed(group().sizeMb)}
                  </Text>
                  <Checkbox
                    testID={`disk-cleanup-${group().id}`}
                    accessibilityLabel={GROUPS[group().id].label}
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
