import { Text, View } from "nsh";
import {
  activePendingEnrollment,
  approveMachineEnrollment,
  denyMachineEnrollment,
  dismissMachineEnrollment,
  enrollmentActionBusy,
  enrollmentError,
} from "../store/app-store";
import { Icon } from "../ui/icons";
import { AppSheet } from "../ui/app-sheet";
import { SheetButton, SheetCard, SheetRow } from "../ui/settings-parts";

export function MachineEnrollmentSheet() {
  const current = () => activePendingEnrollment();

  return (
    <AppSheet
      testID="machine-enrollment-sheet"
      open={current() !== null}
      label="允许这台电脑加入？"
      width={460}
      onClose={() => {
        const entry = current();
        if (entry && !enrollmentActionBusy()) dismissMachineEnrollment(entry.enrollId);
      }}
    >
      <If when={current()}>
        {(entry) => (
          <View class="gap-4">
            <View class="flex-row items-center gap-2.5">
              <Icon name="laptop" size={20} tone="fg" />
              <Text class="text-[15px] font-medium text-foreground">允许这台电脑加入？</Text>
            </View>

            <Text class="text-[13px] leading-[19px] text-muted-foreground">
              这台电脑想连接到你的 Cairn。先核对下面的验证码和它终端里显示的一样，再点允许。
            </Text>

            <SheetCard>
              <SheetRow label="电脑">
                <Text class="text-[13px] font-medium text-foreground">
                  {entry().name || "未命名的电脑"}
                </Text>
              </SheetRow>
              <SheetRow label="验证码">
                <Text
                  testID="machine-enrollment-code"
                  class="font-mono text-[16px] font-semibold tracking-wider text-foreground"
                  style={{ userSelect: "text" }}
                >
                  {entry().code}
                </Text>
              </SheetRow>
            </SheetCard>

            <If when={Boolean(enrollmentError())}>
              <View class="flex-row items-start gap-2 rounded-lg bg-status-error-soft px-3 py-2">
                <Icon name="close" size={14} tone="error" />
                <Text class="flex-1 text-[12.5px] text-status-error">{enrollmentError()}</Text>
              </View>
            </If>

            <View class="flex-row items-center justify-between gap-2 pt-1">
              <SheetButton
                testID="machine-enrollment-later-btn"
                label="稍后"
                disabled={enrollmentActionBusy()}
                onPress={() => dismissMachineEnrollment(entry().enrollId)}
              />
              <View class="flex-row items-center gap-2">
                <SheetButton
                  testID="machine-enrollment-deny-btn"
                  label="拒绝"
                  disabled={enrollmentActionBusy()}
                  onPress={() => void denyMachineEnrollment(entry().enrollId)}
                />
                <SheetButton
                  testID="machine-enrollment-approve-btn"
                  primary
                  label="允许"
                  busy={enrollmentActionBusy()}
                  disabled={enrollmentActionBusy()}
                  onPress={() => void approveMachineEnrollment(entry().enrollId)}
                />
              </View>
            </View>
          </View>
        )}
      </If>
    </AppSheet>
  );
}
