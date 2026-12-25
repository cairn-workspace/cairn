import { Text, View } from "nsh";
import { AlertDialog } from "nsh/base";
import { accountVendorSignsInOncePerRunner } from "../../../../packages/shared/src/records/runner-accounts";
import type { CairnMachine, MachineAccountEntry } from "../api/types";
import { t } from "../i18n";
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

export const hostTitle = (host: CairnMachine) =>
  host.id === SERVER_HOST_ID ? t("addProvider.webLogin") : deviceName(host);

export function accountHosts(): CairnMachine[] {
  return (bootstrapData()?.machines ?? []).filter((host) => host.id !== SERVER_HOST_ID);
}

export function onlineAccountHosts(): CairnMachine[] {
  return accountHosts().filter((host) => Boolean(host.online));
}

export function webOAuthHost(vendor: string): CairnMachine | null {
  const server = serverAccountHost();
  if (!server || !canSignIn(server, vendor)) return null;
  return server;
}

export function accountDisplayHosts(): CairnMachine[] {
  const server = serverAccountHost();
  const hasServerAccounts =
    server !== null &&
    Object.values(server.capabilities?.accounts ?? {}).some((slot) => Boolean(slot && slot.accounts.length > 0));
  return [...accountHosts(), ...(hasServerAccounts && server ? [server] : [])];
}

export function signInItems(vendor: string, window: LoginSheetWindow, onStart?: () => void) {
  const deviceItems = accountHosts()
    .filter((host) => host.capabilities?.accounts?.[vendor])
    .map((host) => ({
      label: `${deviceName(host)}${host.online ? "" : "（离线）"}`,
      disabled: !canSignIn(host, vendor),
      onSelect: () => {
        onStart?.();
        void addAccount(host, vendor, window);
      },
    }));
  const webHost = webOAuthHost(vendor);
  if (!webHost) return deviceItems;
  return [
    ...deviceItems,
    {
      label: t("addProvider.webLogin"),
      disabled: false,
      onSelect: () => {
        onStart?.();
        void addAccount(webHost, vendor, window);
      },
    },
  ];
}

export async function addAccount(host: CairnMachine, vendor: string, window: LoginSheetWindow) {
  const slot = host.capabilities?.accounts?.[vendor];
  const held = slot?.accounts?.[0];
  const target = { hostId: host.id, hostName: hostTitle(host), vendor, window };
  if (slot?.detected) return beginAccountLogin({ ...target, mode: "import" });
  if (!held || !accountVendorSignsInOncePerRunner(vendor)) return beginAccountLogin(target);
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
        剩 <Text class="font-mono" style={{ fontVariant: ["tabular-nums"] }}>{props.line.left}%</Text>
      </Text>
      <Text class="w-9 text-right font-mono text-[11px] text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>{props.line.reset}</Text>
    </View>
  );
}
