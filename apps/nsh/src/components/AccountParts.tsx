import { Text, View } from "nsh";
import { AlertDialog } from "nsh/base";
import { ACCOUNT_VENDORS_SIGNED_IN_ONCE_PER_OS_USER } from "../../../../packages/shared/src/records/runner-accounts";
import type { CairnMachine, MachineAccountEntry } from "../api/types";
import { accountTitle, canSignIn, type QuotaLine } from "../lib/accounts";
import { deviceName, providerName } from "../lib/format";
import {
  beginAccountLogin,
  bootstrapData,
  dropMachineAccount,
  type LoginSheetWindow,
  SERVER_HOST_ID,
  serverAccountHost,
} from "../store/app-store";
import { phrase } from "../lib/phrase";

const ONE_ACCOUNT_VENDORS: readonly string[] = ACCOUNT_VENDORS_SIGNED_IN_ONCE_PER_OS_USER;

export const hostTitle = (host: CairnMachine) => (host.id === SERVER_HOST_ID ? "Cairn 服务器" : deviceName(host));

export function accountHosts(): CairnMachine[] {
  const server = serverAccountHost();
  return [...(bootstrapData()?.machines ?? []), ...(server ? [server] : [])];
}

export function signInItems(vendor: string, window: LoginSheetWindow, onStart?: () => void) {
  return accountHosts()
    .filter((host) => host.capabilities?.accounts?.[vendor])
    .map((host) => ({
      label: `${hostTitle(host)}${host.online ? "" : "（离线）"}`,
      disabled: !canSignIn(host, vendor),
      onSelect: () => {
        onStart?.();
        void addAccount(host, vendor, window);
      },
    }));
}

export async function addAccount(host: CairnMachine, vendor: string, window: LoginSheetWindow) {
  const slot = host.capabilities?.accounts?.[vendor];
  const held = slot?.accounts?.[0];
  const target = { hostId: host.id, hostName: hostTitle(host), vendor, window };
  if (slot?.detected) return beginAccountLogin({ ...target, mode: "import" });
  if (!held || !ONE_ACCOUNT_VENDORS.includes(vendor)) return beginAccountLogin(target);
  const answer = await AlertDialog.show({
    title: `替换 ${providerName(vendor)} 账号？`,
    description: `${hostTitle(host)} 只能登录一个 ${providerName(vendor)} 账号，${accountTitle(held)} 会先退出。`,
    actions: [
      { id: "cancel", label: "取消", role: "cancel" },
      { id: "replace", label: "替换", role: "destructive" },
    ],
  });
  if (answer.action === "replace") return beginAccountLogin({ ...target, mode: "replace" });
}

export async function removeAccount(host: CairnMachine, vendor: string, account: MachineAccountEntry) {
  const name = accountTitle(account);
  const answer = await AlertDialog.show({
    title: phrase`从 ${hostTitle(host)} 移除 ${name}？`,
    description: account.hostLogin
      ? `${hostTitle(host)} 上的 ${providerName(vendor)} 也会退出登录，之后要重新登录才能用。`
      : phrase`只从 ${hostTitle(host)} 移除，之后要重新登录才能用。`,
    actions: [
      { id: "cancel", label: "取消", role: "cancel" },
      { id: "remove", label: "移除", role: "destructive" },
    ],
  });
  if (answer.action === "remove") await dropMachineAccount(host.id, vendor, account.id, name);
}

export function QuotaRow(props: { line: QuotaLine; barWidth?: number }) {
  const width = () => props.barWidth ?? 64;
  return (
    <View class="h-[18px] flex-row items-center gap-2">
      <Text class="min-w-0 flex-1 text-[11px] text-muted-foreground" style={{ numberOfLines: 1 }}>
        {props.line.label}
      </Text>
      <View class="h-1.5 overflow-hidden rounded-full bg-foreground/[0.09]" style={{ width: width() }}>
        <View
          style={{ width: (width() * props.line.left) / 100 }}
          class={`h-1.5 rounded-full ${props.line.left < 15 ? "bg-status-waiting" : "bg-primary"}`}
        />
      </View>
      <Text class="w-14 text-right text-[11px] text-foreground" style={{ numberOfLines: 1 }}>
        剩 {props.line.left}%
      </Text>
      <Text class="w-9 text-right text-[11px] text-muted-foreground">{props.line.reset}</Text>
    </View>
  );
}
