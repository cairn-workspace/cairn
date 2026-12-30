import { AlertDialog } from "nsh/base";
import { t } from "../../i18n";
import { accountLoginModeFor, type TaskAccountState } from "../../lib/task-account";
import { beginAccountLogin } from "../../store/app-store";

export function triggerTaskAccountLogin(state: TaskAccountState, onClose?: () => void) {
  if (!state.hostId || !state.vendor) return;
  const target = { hostId: state.hostId, hostName: state.hostName, vendor: state.vendor, window: "main" as const };
  const mode = accountLoginModeFor(state.vendor, state.slot);
  onClose?.();
  if (mode === "replace") {
    const held = state.slot?.accounts?.[0];
    void AlertDialog.show({
      title: t("taskAccount.replaceTitle", { vendor: state.vendorLabel }),
      description: t("taskAccount.replaceDesc", {
        host: state.hostName,
        vendor: state.vendorLabel,
        held: held?.identity ?? held?.label ?? t("taskAccount.currentFallback"),
      }),
      actions: [
        { id: "cancel", label: t("taskAccount.cancel"), role: "cancel" },
        { id: "replace", label: t("taskAccount.replace"), role: "destructive" },
      ],
    }).then((answer) => {
      if (answer.action === "replace") void beginAccountLogin({ ...target, mode: "replace" });
    });
    return;
  }
  void beginAccountLogin(mode ? { ...target, mode } : target);
}
