import { Text, View } from "nsh";
import type { InstallProgress } from "../../api/types";
import { t } from "../../i18n";
import { formatBytes } from "../../lib/format";
import { NativeTooltip } from "../../ui/native-tooltip";

const BAR_PX = 88;

export function installShare(progress: InstallProgress): number {
  const within =
    progress.unit === "percent"
      ? (progress.completed ?? 0) / 100
      : progress.total
        ? (progress.completed ?? 0) / progress.total
        : 0;
  const stage = progress.phase === "completed" ? 1 : Math.min(1, Math.max(0, within));
  return Math.min(1, (progress.stageIndex + stage) / Math.max(1, progress.totalStages));
}

function amount(progress: InstallProgress): string {
  const { completed, total, unit } = progress;
  if (completed === undefined) return "";
  if (unit === "percent") return `${Math.round(completed)}%`;
  const show = (value: number) => (unit === "bytes" ? formatBytes(value) : String(value));
  return total ? `${show(completed)} / ${show(total)}` : show(completed);
}

export function InstallProgressLine(props: { runtime: string; progress: InstallProgress }) {
  const failed = () => props.progress.phase === "failed";
  const about = () =>
    [props.progress.message ?? props.progress.step, failed() ? "" : amount(props.progress)].filter(Boolean).join(" · ");
  return (
    <NativeTooltip text={about()}>
      <View testID={`install-progress-${props.runtime}`} accessibilityLabel={about()} class="flex-row items-center gap-2.5">
        <If when={failed()}>
          <Text class="text-[12px] text-status-error">{t("install.failed")}</Text>
        </If>
        <If when={!failed()}>
          <View class="h-1 overflow-hidden rounded-full bg-foreground/[0.12]" style={{ width: BAR_PX }}>
            <View class="h-1 rounded-full bg-primary" style={{ width: BAR_PX * installShare(props.progress) }} />
          </View>
          <Text
            class="w-9 text-right text-[12px] text-muted-foreground"
            style={{ fontVariant: ["tabular-nums"] }}
          >{`${Math.round(installShare(props.progress) * 100)}%`}</Text>
        </If>
      </View>
    </NativeTooltip>
  );
}
