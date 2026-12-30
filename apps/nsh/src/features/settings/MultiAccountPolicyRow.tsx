import { View } from "nsh";
import {
  ACCOUNT_ROUTING_MODES,
  type AccountRoutingMode,
} from "../../../../../packages/shared/src/models/account-weight";
import { t } from "../../i18n";
import { setVendorPolicyMode, vendorPolicyState } from "../../store/account-switching";
import { useFallibleAction } from "../../ui/fallible-action";
import { InlineErrorSlot } from "../../ui/feedback";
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
  const policyAction = useFallibleAction({ resetOn: () => props.vendor });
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
    <View>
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
            disabled={state().disabled || policyAction.pending()}
            items={() =>
              ACCOUNT_ROUTING_MODES.map((mode) => ({
                label: policyLabel(mode),
                checked: state().mode === mode,
                onSelect: () => {
                  void policyAction.run(
                    async () => {
                      await setVendorPolicyMode(props.vendor, mode, accountDisplayHosts());
                      if (vendorPolicyState(props.vendor, accountDisplayHosts()).mode !== mode) {
                        return { ok: false, error: t("models.policySaveFailed") };
                      }
                      return { ok: true };
                    },
                    { fallbackError: t("models.policySaveFailed") },
                  );
                },
              }))
            }
          />
        </SettingsRow>
      </SettingsGroup>
      <InlineErrorSlot
        compact
        slotHeight={36}
        slotTestID="multi-account-policy-error-slot"
        testID="multi-account-policy-error"
        message={policyAction.error()}
        onDismiss={policyAction.clearError}
      />
    </View>
  );
}
