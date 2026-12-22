import { Image, openUrl, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { accountDisplay, quotaLines } from "../lib/accounts";
import { providerName } from "../lib/format";
import {
  accountLogin,
  beginAccountLogin,
  type LoginSheetWindow,
  renameMachineAccount,
  sendAccountLoginCode,
  stopAccountLogin,
} from "../store/app-store";
import { CopyButton } from "../ui/copy-button";
import { EngineMark, Icon } from "../ui/icons";
import { Spinner } from "../ui/loading";
import { SHEET_INPUT } from "../ui/fields";
import { FormSheet, SheetCard, SheetRow } from "../ui/settings-parts";
import { QuotaRow } from "./AccountParts";

const WAITING = {
  starting: "正在启动登录…",
  "open-url": "在打开的网页里完成登录，这里会自动继续。",
  "enter-code": "登录后网页会显示一段代码，粘贴到下面。",
  scan: "用手机 App 扫码并确认。",
  completed: "登录成功，正在读取套餐和额度…",
  failed: "",
  cancelled: "已取消",
} as const;

const OUTCOME = {
  added: "已添加",
  "already-there": "重复登录：这台机器上已经有这个账号，没有再加一份。要加别的账号，请先在网页里换一个账号登录。",
  "signed-in-again": "已重新登录",
} as const;

export function AccountLoginSheet(props: { window: LoginSheetWindow }) {
  const code = signal("");
  const customLabel = signal("");
  const login = () => {
    const current = accountLogin();
    return current?.window === props.window ? current : null;
  };
  const status = () => login()?.status;
  const state = () => status()?.state ?? "starting";
  const vendor = () => login()?.vendor ?? "";
  const outcome = () => login()?.outcome ?? null;
  const checking = () => login()?.checkingCode === true;
  const asksCode = () => state() === "enter-code";
  const failed = () => state() === "failed";
  const spins = () => !outcome() && !failed() && (checking() || state() === "starting" || state() === "open-url" || state() === "completed");
  const repeated = () => outcome()?.kind === "already-there";
  const line = () => {
    const result = outcome();
    if (result) return OUTCOME[result.kind];
    if (failed()) return `没有登录成功，账号没有变化。${status()?.error ?? ""}`;
    return checking() ? "正在核对代码…" : WAITING[state()];
  };

  const close = () => {
    code.set("");
    customLabel.set("");
    void stopAccountLogin();
  };
  const proceed = () => {
    const current = login();
    if (!current) return;
    if (outcome()) {
      const nextLabel = customLabel().trim();
      const targetAccountId = outcome()?.account?.id ?? status()?.accountId;
      if (nextLabel && targetAccountId) {
        void renameMachineAccount(current.hostId, current.vendor, targetAccountId, nextLabel);
      }
      return close();
    }
    if (failed()) return void beginAccountLogin({ ...current, label: customLabel().trim() || undefined });
    if (asksCode() && code().trim()) void sendAccountLoginCode(code().trim());
  };

  return (
    <FormSheet
      testID="account-login-sheet"
      open={login() !== null}
      icon={<EngineMark runtime={vendor()} size={22} />}
      title={`${login()?.accountId ? "重新登录" : "添加"} ${providerName(vendor())} 账号`}
      confirm={outcome() ? "完成" : failed() ? "重试" : "继续"}
      busy={checking() || state() === "starting" || (state() === "completed" && !outcome())}
      disabled={!outcome() && !failed() && !(asksCode() && code().trim().length > 0)}
      settled={outcome() !== null}
      onConfirm={proceed}
      onClose={close}
    >
      <SheetCard>
        <SheetRow label="保存在">
          <Text class="text-[13px] text-muted-foreground">{login()?.hostName ?? ""}</Text>
        </SheetRow>
        <SheetRow label="备注名称" hint="可选，例如：工作号、个人号">
          <Input
            testID="account-login-label"
            value={customLabel()}
            onChange={(e) => customLabel.set(e.value)}
            placeholder="留空则显示邮箱或默认名"
            class={SHEET_INPUT}
            style={{ width: 210 }}
          />
        </SheetRow>
        <View class="gap-3 py-3" style={{ minHeight: 140 }}>
          <View class="min-h-[19px] flex-row items-center gap-2">
            <If when={spins()}>
              <Spinner size={14} />
            </If>
            <If when={outcome()}>
              <Icon name={repeated() ? "info" : "check"} size={16} tone={repeated() ? "waiting" : "fg"} />
            </If>
            <Text
              testID="account-login-line"
              class={`min-w-0 flex-1 text-[13px] leading-[19px] ${
                failed() ? "text-status-error" : repeated() ? "text-status-waiting" : "text-foreground"
              }`}
            >
              {line()}
            </Text>
          </View>
          <If when={outcome()}>
            {(result) => {
              const info = () => (result().account ? accountDisplay(result().account!, vendor()) : null);
              return (
                <View testID="account-login-outcome" class="gap-1.5">
                  <View class="flex-row items-center gap-1.5">
                    <Text class="text-[13px] font-medium text-foreground">
                      {info()?.primary ?? "额度稍后会显示在账号列表里"}
                    </Text>
                    <If when={info()?.secondary}>
                      {(sec) => <Text class="text-[12px] text-muted-foreground">{sec()}</Text>}
                    </If>
                    <If when={result().account?.plan}>
                      {(plan) => (
                        <Text class="rounded-[5px] bg-foreground/[0.08] px-1.5 py-[1px] text-[10.5px] text-muted-foreground">
                          {plan()}
                        </Text>
                      )}
                    </If>
                  </View>
                  <Each of={result().account ? quotaLines(result().account!) : []} key={(q) => q.id}>
                    {(q) => <QuotaRow line={q()} barWidth={96} />}
                  </Each>
                </View>
              );
            }}
          </If>
          <If when={status()?.userCode}>
            {(userCode) => (
              <View class="flex-row items-center gap-2">
                <Text class="font-mono text-[18px] text-foreground" style={{ userSelect: "text" }}>
                  {userCode()}
                </Text>
                <CopyButton text={userCode} label="复制代码" copiedLabel="已复制代码" />
              </View>
            )}
          </If>
          <If when={status()?.qr}>
            {(qr) => (
              <Image
                accessibilityLabel="登录二维码"
                src={`data:image/png;base64,${qr()}`}
                class="self-center bg-white"
                style={{ width: 200, height: 200, borderRadius: 10 }}
              />
            )}
          </If>
          <If when={asksCode()}>
            <Input
              testID="account-login-code"
              autoFocus
              disabled={checking()}
              value={code()}
              onChange={(e) => code.set(e.value)}
              onSubmit={proceed}
              placeholder="粘贴代码"
              class={`${SHEET_INPUT} font-mono ${checking() ? "opacity-60" : ""}`}
            />
          </If>
          <If when={(asksCode() || state() === "open-url") && status()?.url}>
            {(url) => (
              <View class="flex-row items-center gap-1.5">
                <Button testID="account-login-open" onPress={() => void openUrl(String(url()))} class="hover:opacity-70">
                  <Text class="text-[12px] text-muted-foreground underline">再打开一次网页</Text>
                </Button>
                <CopyButton
                  testID="account-login-copy"
                  text={() => String(url())}
                  label="复制链接，用别的浏览器登录"
                  copiedLabel="已复制链接"
                />
              </View>
            )}
          </If>
        </View>
      </SheetCard>
    </FormSheet>
  );
}
