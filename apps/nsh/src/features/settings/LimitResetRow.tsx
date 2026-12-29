import { Text, View } from "nsh";
import { AlertDialog } from "nsh/base";
import type { CairnMachine, LimitReset, MachineAccountEntry } from "../../api/types";
import { t } from "../../i18n";
import { formatResetMoment } from "../../lib/format";
import { useLimitResetResult } from "../../store/app-store";
import { useFallibleAction } from "../../ui/fallible-action";
import { InlineError } from "../../ui/feedback";
import { Icon } from "../../ui/icons";
import { MacButton } from "../../ui/primitives";

export function nextReset(account: MachineAccountEntry): LimitReset | undefined {
  return (account.limitResets?.resets ?? [])
    .filter((reset) => reset.status === "available")
    .sort((a, b) => (a.expiresAt ?? Number.MAX_SAFE_INTEGER) - (b.expiresAt ?? Number.MAX_SAFE_INTEGER))[0];
}

export function LimitResetRow(props: { host: CairnMachine; vendor: string; account: MachineAccountEntry; name: string }) {
  const action = useFallibleAction({ resetOn: () => `${props.host.id}:${props.account.id}` });
  const left = () => props.account.limitResets?.available ?? 0;
  const next = () => nextReset(props.account);
  const redeeming = () => props.account.limitResets?.resets?.some((reset) => reset.status === "redeeming") === true;
  const summary = () => {
    const expiresAt = next()?.expiresAt;
    return [
      t("limitReset.left", { count: left() }),
      expiresAt !== undefined ? t("limitReset.expires", { at: formatResetMoment(expiresAt, Date.now()) }) : "",
    ]
      .filter(Boolean)
      .join(" · ");
  };
  const executeReset = () =>
    action.run(() => useLimitResetResult(props.host.id, props.vendor, props.account.id, next()?.id), {
      fallbackError: t("limitReset.failed"),
    });
  const run = async () => {
    if (action.pending() || redeeming()) return;
    const answer = await AlertDialog.show({
      title: t("limitReset.confirm", { name: props.name }),
      description: t("limitReset.confirmDetail", { count: left() }),
      actions: [
        { id: "cancel", label: t("accountParts.cancel"), role: "cancel" },
        { id: "use", label: t("limitReset.use") },
      ],
    });
    if (answer.action !== "use") return;
    await executeReset();
  };
  return (
    <If when={left() > 0 || redeeming() || Boolean(action.error())}>
      <View class="gap-1">
        <View testID={`limit-reset-${props.account.id}`} class="min-h-[28px] flex-row items-center gap-2">
          <Icon name="refresh-cw" size={12} tone="muted" />
          <Text class="min-w-0 flex-1 text-[12px] text-muted-foreground" style={{ numberOfLines: 1 }}>
            {summary()}
          </Text>
          <MacButton
            testID={`limit-reset-use-${props.account.id}`}
            label={t("limitReset.use")}
            busy={action.pending() || redeeming()}
            disabled={!props.host.online}
            onPress={() => void run()}
          />
        </View>
        <If when={action.error()}>
          {(err) => (
            <InlineError
              testID={`limit-reset-error-${props.account.id}`}
              message={err()}
              onRetry={() => void executeReset()}
              onDismiss={action.clearError}
              compact
            />
          )}
        </If>
      </View>
    </If>
  );
}
