import { t } from "../../i18n";
import { resolveBackendUpdateNoticeState } from "../../lib/backend-update-notice";
import {
  hostRestartNoticeVisible,
  hostRestartPendingOnIdle,
  hostRestartSwitchError,
  hostSwitchingNow,
  switchLocalHostNow,
} from "../../store/app-store";
import { NoticePill } from "../../ui/notice-pill";

export function BackendUpdateNotice() {
  const noticeState = () =>
    resolveBackendUpdateNoticeState({
      restartPendingOnIdle: hostRestartPendingOnIdle(),
      noticeVisible: hostRestartNoticeVisible(),
      switchError: hostRestartSwitchError(),
    });
  return (
    <If when={noticeState().visible}>
      <NoticePill
        testID="backend-update-notice"
        tone={hostRestartSwitchError() ? "error" : "warn"}
        loading={hostSwitchingNow()}
        message={
          hostRestartSwitchError()
            ? t("backendUpdateNotice.switchFailed", { message: hostRestartSwitchError() ?? "" })
            : t("backendUpdateNotice.blockedLong")
        }
        action={{
          testID: "backend-update-switch-now",
          label: hostSwitchingNow()
            ? t("backendUpdateNotice.switching")
            : hostRestartSwitchError()
              ? t("backendUpdateNotice.retry")
              : t("backendUpdateNotice.switchNow"),
          disabled: hostSwitchingNow(),
          onPress: () => void switchLocalHostNow(),
        }}
      />
    </If>
  );
}
