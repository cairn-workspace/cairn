import { linkedSignal, signal } from "nsh";
import { Input } from "nsh/base";
import { renameMachineAccount } from "../store/app-store";
import { SHEET_INPUT } from "../ui/fields";
import { Icon } from "../ui/icons";
import { FormSheet, SheetCard, SheetRow } from "../ui/settings-parts";

export const renamingAccount = signal<{ hostId: string; vendor: string; accountId: string; initial: string } | null>(null);

export function RenameAccountSheet() {
  const name = linkedSignal(() => renamingAccount()?.initial ?? "");
  const busy = signal(false);
  const submit = async () => {
    const account = renamingAccount();
    const next = name().trim();
    if (!account || !next) return;
    busy.set(true);
    const renamed = await renameMachineAccount(account.hostId, account.vendor, account.accountId, next);
    busy.set(false);
    if (renamed) renamingAccount.set(null);
  };
  return (
    <FormSheet
      testID="account-rename-sheet"
      open={renamingAccount() !== null}
      icon={<Icon name="user" size={18} tone="fg" />}
      title="重命名账号"
      confirm="保存"
      busy={busy()}
      disabled={!name().trim()}
      onConfirm={() => void submit()}
      onClose={() => renamingAccount.set(null)}
    >
      <SheetCard>
        <SheetRow label="账号名称" hint="邮箱会显示在名称右侧">
          <Input
            testID="account-rename-input"
            autoFocus
            selectTextOnFocus
            value={name()}
            onChange={(e) => name.set(e.value)}
            onSubmit={() => void submit()}
            class={SHEET_INPUT}
            style={{ width: 220 }}
          />
        </SheetRow>
      </SheetCard>
    </FormSheet>
  );
}
