import { t } from "../../i18n";
import { toastMessage } from "../../lib/toast";
import { connectionError, connectionState, loginExpired, reconnect, reconnecting, signInAgain } from "../../store/app-store";
import { NoticePill } from "../../ui/notice-pill";

const reason = () => (connectionError() ?? "").split("，")[0] || t("connectionNotice.defaultReason");
const alreadySaid = () => toastMessage()?.includes(reason()) ?? false;

export function ConnectionNotice() {
  return (
    <If when={connectionState() === "error" && !alreadySaid()}>
      <NoticePill
        testID="connection-notice"
        tone={loginExpired() ? "error" : "warn"}
        loading={!loginExpired()}
        message={loginExpired() ? t("connectionNotice.loginExpired") : t("connectionNotice.reconnecting", { reason: reason() })}
        action={{
          testID: loginExpired() ? "connection-sign-in" : "connection-retry",
          label: loginExpired() ? t("connectionNotice.relogin") : t("connectionNotice.retry"),
          disabled: reconnecting(),
          onPress: () => (loginExpired() ? signInAgain() : void reconnect()),
        }}
      />
    </If>
  );
}
