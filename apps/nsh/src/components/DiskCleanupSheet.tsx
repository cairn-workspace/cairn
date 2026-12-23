import { signal, Text, View } from "nsh";
import { Checkbox } from "nsh/base";
import type { DiskNotice } from "../lib/disk-notice";
import { deviceName } from "../lib/format";
import { openMachineSettings, showToast } from "../store/app-store";
import { DiskGauge, Icon } from "../ui/icons";
import { FormSheet, SheetButton, SheetCard, SheetRow } from "../ui/settings-parts";

interface CleanupBucket {
  id: string;
  label: string;
  hint: string;
  sizeGb: number;
}

const DEFAULT_BUCKETS: readonly CleanupBucket[] = [
  { id: "worktrees", label: "已结束的任务工作树", hint: "已合并或超过 7 天未动的工作树目录", sizeGb: 18.4 },
  { id: "caches", label: "构建与依赖缓存", hint: "可自动重建的 Cargo、pnpm 与临时编译产物", sizeGb: 11.2 },
  { id: "logs", label: "历史运行日志", hint: "超过 14 天的任务输出与截图缓存", sizeGb: 3.6 },
];

export function formatReclaimed(gb: number): string {
  return gb >= 1 ? `${gb.toFixed(1)} GB` : `${Math.round(gb * 1024)} MB`;
}

export function DiskCleanupSheet(props: {
  open: boolean;
  notice: DiskNotice;
  onCleaned: (freedGb: number) => void;
  onClose: () => void;
}) {
  const picked = signal<Record<string, boolean>>({ worktrees: true, caches: true, logs: false });
  const busy = signal(false);
  const totalGb = () => DEFAULT_BUCKETS.reduce((sum, b) => sum + (picked()[b.id] ? b.sizeGb : 0), 0);
  const toggle = (id: string) => picked.update((all) => ({ ...all, [id]: !all[id] }));

  const clean = () => {
    const freed = totalGb();
    if (busy() || freed <= 0) return;
    busy.set(true);
    setTimeout(() => {
      busy.set(false);
      props.onCleaned(freed);
      showToast(`已在 ${deviceName(props.notice.machine)} 释放 ${formatReclaimed(freed)}`, { tone: "ok" });
      props.onClose();
    }, 320);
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
          <Text class="text-[10px] font-medium text-foreground">{`${props.notice.usedPercent}%`}</Text>
        </View>
      }
      onClose={props.onClose}
      footer={
        <Text testID="disk-cleanup-total" class="text-[12px] text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>
          {totalGb() > 0 ? `预计释放 ${formatReclaimed(totalGb())}` : "请先选择要清理的项目"}
        </Text>
      }
      actions={
        <View class="flex-row items-center gap-2">
          <SheetButton
            testID="disk-cleanup-machine"
            label="查看执行机"
            disabled={busy()}
            onPress={() => {
              props.onClose();
              openMachineSettings(props.notice.machine.id);
            }}
          />
          <SheetButton
            testID="disk-cleanup-confirm"
            label={busy() ? "正在清理…" : "清理所选"}
            primary
            busy={busy()}
            disabled={totalGb() <= 0}
            onPress={clean}
          />
        </View>
      }
    >
      <View class="gap-3.5">
        <View class="flex-row items-center gap-1.5">
          <Icon name="monitor" size={12} tone="muted" />
          <Text class="text-[13px] text-muted-foreground">
            {`${deviceName(props.notice.machine)} · ${props.notice.title}`}
          </Text>
        </View>
        <SheetCard>
          <Each of={DEFAULT_BUCKETS} key={(b) => b.id}>
            {(bucket) => (
              <SheetRow label={bucket().label} hint={bucket().hint}>
                <View class="flex-row items-center gap-2.5 shrink-0">
                  <Text class="text-[12.5px] text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>
                    {formatReclaimed(bucket().sizeGb)}
                  </Text>
                  <Checkbox
                    testID={`disk-cleanup-${bucket().id}`}
                    accessibilityLabel={bucket().label}
                    checked={Boolean(picked()[bucket().id])}
                    onChange={() => toggle(bucket().id)}
                    class="p-0"
                  >
                    <View
                      class={`h-4 w-4 items-center justify-center rounded-[5px] ${
                        picked()[bucket().id] ? "bg-primary" : "border border-foreground/[0.28]"
                      }`}
                    >
                      <If when={picked()[bucket().id]}>
                        <Icon name="check" size={12} tone="primary-fg" />
                      </If>
                    </View>
                  </Checkbox>
                </View>
              </SheetRow>
            )}
          </Each>
        </SheetCard>
        <Text class="text-[12px] leading-[17px] text-muted-foreground">
          目前为交互预览流程；正式清理接口接入后将直接回传执行机真实释放容量。
        </Text>
      </View>
    </FormSheet>
  );
}
