import { Text, View } from "nsh";
import type { InstallProgress } from "../../api/types";
import { t } from "../../i18n";
import { formatBytes } from "../../lib/format";
import { runtimeInstallShare } from "../../lib/runtime-updates";
import { NativeTooltip } from "../../ui/native-tooltip";

const BAR_PX = 88;

export const installShare = runtimeInstallShare;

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
          <View class="h-[3px] overflow-hidden rounded-full bg-foreground/[0.08]" style={{ width: BAR_PX }}>
            <View class="h-full rounded-full bg-update-accent" style={{ width: BAR_PX * installShare(props.progress) }} />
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
