import { Text, View } from "nsh";
import { connectionError, connectionState, loginExpired, reconnect, reconnecting, signInAgain } from "../store/app-store";
import { FloatingSurface } from "../ui/floating-primitives";
import { Spinner } from "../ui/loading";
import { MacButton, StatusDot } from "../ui/primitives";
import { TOP_BAR_HEIGHT } from "../ui/scroll-edge";
import { findBarRoom } from "./ConversationFind";

const GAP = 4;

function ConnectionPill() {
  const reason = () => (connectionError() ?? "").split("，")[0] || "连不上服务器";
  return (
    <View
      style={{ position: "absolute", top: TOP_BAR_HEIGHT + GAP + findBarRoom(), left: 0, right: 0, pointerEvents: "box-none" }}
      class="items-center px-4"
    >
      <FloatingSurface preset="pill" testID="connection-notice" class="h-8 max-w-full flex-row items-center gap-2 pl-3 pr-1">
        <If when={loginExpired()}>
          <StatusDot tone="error" size={6} />
        </If>
        <If when={!loginExpired()}>
          <Spinner size={12} />
        </If>
        <Text class="min-w-0 shrink pr-1 text-[13px] text-foreground" style={{ numberOfLines: 1 }}>
          {loginExpired() ? "登录已失效" : `${reason()}，正在重连`}
        </Text>
        <MacButton
          testID={loginExpired() ? "connection-sign-in" : "connection-retry"}
          label={loginExpired() ? "重新登录" : "重试"}
          class="h-6 rounded-full"
          disabled={reconnecting()}
          onPress={() => (loginExpired() ? signInAgain() : void reconnect())}
        />
      </FloatingSurface>
    </View>
  );
}

export function ConnectionNotice() {
  return (
    <If when={connectionState() === "error"}>
      <ConnectionPill />
    </If>
  );
}
