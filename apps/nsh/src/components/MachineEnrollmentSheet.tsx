import { Text, View } from "nsh";
import { Dialog } from "nsh/base";
import {
  activePendingEnrollment,
  approveMachineEnrollment,
  denyMachineEnrollment,
  dismissMachineEnrollment,
  enrollmentActionBusy,
  enrollmentError,
} from "../store/app-store";
import { Icon } from "../ui/icons";
import { MacButton } from "../ui/primitives";
import { SheetCard, SheetRow } from "../ui/settings-parts";
import { SURFACE_PRESETS, surfaceShellClass } from "../ui/surface-tokens";

export function MachineEnrollmentSheet() {
  const current = () => activePendingEnrollment();

  return (
    <Dialog
      testID="machine-enrollment-sheet"
      open={current() !== null}
      onClose={() => {
        const entry = current();
        if (entry && !enrollmentActionBusy()) dismissMachineEnrollment(entry.enrollId);
      }}
      class={`w-[420px] rounded-[20px] p-5 ${surfaceShellClass("sheet")}`}
      style={{ ...SURFACE_PRESETS.sheet, borderCurve: "continuous" }}
    >
      <If when={current()}>
        {(entry) => (
          <View class="gap-4">
            <View class="flex-row items-center gap-2.5">
              <Icon name="laptop" size={20} tone="fg" />
              <Text class="text-[15px] font-medium text-foreground">Authorize Executor Machine</Text>
            </View>

            <Text class="text-[13px] leading-[19px] text-muted-foreground">
              A new executor machine wants to join this server. Verify that the code below matches the code shown in the machine terminal before approving.
            </Text>

            <SheetCard>
              <SheetRow label="Machine">
                <Text class="text-[13px] font-medium text-foreground">
                  {entry().name || "Unnamed machine"}
                </Text>
              </SheetRow>
              <SheetRow label="Verification Code">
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
              <MacButton
                testID="machine-enrollment-later-btn"
                label="Later"
                disabled={enrollmentActionBusy()}
                onPress={() => dismissMachineEnrollment(entry().enrollId)}
              />
              <View class="flex-row items-center gap-2">
                <MacButton
                  testID="machine-enrollment-deny-btn"
                  label="Deny"
                  disabled={enrollmentActionBusy()}
                  onPress={() => void denyMachineEnrollment(entry().enrollId)}
                />
                <MacButton
                  testID="machine-enrollment-approve-btn"
                  variant="primary"
                  label="Approve"
                  busy={enrollmentActionBusy()}
                  disabled={enrollmentActionBusy()}
                  onPress={() => void approveMachineEnrollment(entry().enrollId)}
                />
              </View>
            </View>
          </View>
        )}
      </If>
    </Dialog>
  );
}
