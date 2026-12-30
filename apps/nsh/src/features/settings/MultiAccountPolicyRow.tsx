import {
  ACCOUNT_ROUTING_MODES,
  type AccountRoutingMode,
} from "../../../../../packages/shared/src/models/account-weight";
import { t } from "../../i18n";
import { setVendorPolicyMode, vendorPolicyState } from "../../store/account-switching";
import { accountDisplayHosts } from "./AccountParts";
import { PopUpButton, SettingsGroup, SettingsRow } from "../../ui/primitives";

function policyLabel(mode: AccountRoutingMode): string {
  if (mode === "order") return t("models.multiAccountPolicyOrder");
  if (mode === "manual") return t("models.multiAccountPolicyManual");
  return t("models.multiAccountPolicyBalanced");
}

function policySubtitle(mode: AccountRoutingMode): string {
  if (mode === "order") return t("models.multiAccountPolicyOrderDesc");
  if (mode === "manual") return t("models.multiAccountPolicyManualDesc");
  return t("models.multiAccountPolicyBalancedDesc");
}

export function MultiAccountPolicyRow(props: { vendor: string }) {
  const state = () => vendorPolicyState(props.vendor, accountDisplayHosts());
  const description = () => {
    const current = state();
    if (current.disabledReason === "single_os_login") {
      return t("models.multiAccountPolicySingleOsLogin");
    }
    if (current.disabledReason === "needs_more_accounts") {
      return t("models.multiAccountPolicyNeedsMore");
    }
    return policySubtitle(current.mode);
  };

  return (
    <SettingsGroup>
      <SettingsRow
        label={t("models.multiAccountPolicyLabel")}
        description={description()}
        bordered={false}
      >
        <PopUpButton
          testID="multi-account-policy-menu"
          accessibilityLabel={t("models.multiAccountPolicyLabel")}
          value={policyLabel(state().mode)}
          disabled={state().disabled}
          items={() =>
            ACCOUNT_ROUTING_MODES.map((mode) => ({
              label: policyLabel(mode),
              checked: state().mode === mode,
              onSelect: () => void setVendorPolicyMode(props.vendor, mode, accountDisplayHosts()),
            }))
          }
        />
      </SettingsRow>
    </SettingsGroup>
  );
}
