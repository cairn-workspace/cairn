import { t } from "../../i18n";
import { hostRestartPendingOnIdle, hostSwitchingNow, switchLocalHostNow } from "../../store/app-store";
import { NoticePill } from "../../ui/notice-pill";

export function BackendUpdateNotice() {
  return (
    <If when={hostRestartPendingOnIdle()}>
      <NoticePill
        testID="backend-update-notice"
        tone="warn"
        loading={hostSwitchingNow()}
        message={t("backendUpdateNotice.pending")}
        action={{
          testID: "backend-update-switch-now",
          label: hostSwitchingNow() ? t("backendUpdateNotice.switching") : t("backendUpdateNotice.switchNow"),
          disabled: hostSwitchingNow(),
          onPress: () => void switchLocalHostNow(),
        }}
      />
    </If>
  );
}
