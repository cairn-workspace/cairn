import { View } from "nsh";
import { t } from "../i18n";
import { toastMessage, toastRoom } from "../lib/toast";
import { connectionError, connectionState, loginExpired, reconnect, reconnecting, signInAgain } from "../store/app-store";
import { TOP_BAR_HEIGHT } from "../ui/scroll-edge";
import { StatusGlassPill } from "../ui/status-glass-pill";
import { findBarRoom } from "./ConversationFind";

const GAP = 4;

const reason = () => (connectionError() ?? "").split("，")[0] || t("connectionNotice.defaultReason");
const alreadySaid = () => toastMessage()?.includes(reason()) ?? false;

function ConnectionPill() {
  return (
    <View
      style={{ position: "absolute", top: Math.max(TOP_BAR_HEIGHT + findBarRoom(), toastRoom()) + GAP, left: 0, right: 0, pointerEvents: "box-none" }}
      class="items-center px-4"
    >
      <StatusGlassPill
        preset="pill"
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
    </View>
  );
}

export function ConnectionNotice() {
  return (
    <If when={connectionState() === "error" && !alreadySaid()}>
      <ConnectionPill />
    </If>
  );
}
