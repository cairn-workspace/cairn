import { resolveAccountSwitchNoticeMessage } from "../../lib/account-switch-notice";
import { activeAccountSwitches, bootstrapData, currentOarSession } from "../../store/app-store";
import { openTaskThreadSessions } from "../../store/app-store/task-threads";
import { NoticePill } from "../../ui/notice-pill";

export function AccountSwitchNotice() {
  const message = () =>
    resolveAccountSwitchNoticeMessage({
      activeSwitches: activeAccountSwitches(),
      sessions: [currentOarSession(), ...openTaskThreadSessions()],
      boot: bootstrapData(),
    });
  return (
    <If when={message()}>
      {(msg) => <NoticePill testID="account-switch-notice" tone="info" loading message={msg()} />}
    </If>
  );
}
