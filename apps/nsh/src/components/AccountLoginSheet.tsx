import { Image, openUrl, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { providerName } from "../lib/format";
import { accountLogin, beginAccountLogin, sendAccountLoginCode, stopAccountLogin } from "../store/app-store";
import { CopyButton } from "../ui/copy-button";
import { EngineMark } from "../ui/icons";
import { FormSheet, SHEET_INPUT, SheetCard, SheetRow } from "../ui/settings-parts";

const STEP_TEXT = {
  starting: "正在启动登录…",
  "open-url": "在打开的网页里完成登录，这里会自动继续。",
  "enter-code": "登录后网页会显示一段代码，粘贴到下面。",
  scan: "用手机 App 扫码并确认。",
  completed: "登录完成，正在读取套餐和额度…",
  cancelled: "已取消",
} as const;

export function AccountLoginSheet() {
  const code = signal("");
  const sending = signal(false);
  const state = () => accountLogin()?.status.state ?? "starting";
  const status = () => accountLogin()?.status;
  const vendor = () => accountLogin()?.vendor ?? "";
  const asksCode = () => state() === "enter-code";
  const failed = () => state() === "failed";

  const close = () => {
    code.set("");
    void stopAccountLogin();
  };
  const proceed = async () => {
    const login = accountLogin();
    if (!login) return;
    if (failed()) {
      void beginAccountLogin({ hostId: login.hostId, hostName: login.hostName, vendor: login.vendor, mode: login.mode });
      return;
    }
    if (!asksCode() || !code().trim() || sending()) return;
    sending.set(true);
    if (await sendAccountLoginCode(code().trim())) code.set("");
    sending.set(false);
  };

  return (
    <FormSheet
      testID="account-login-sheet"
      open={accountLogin() !== null}
      icon={<EngineMark runtime={vendor()} size={22} />}
      title={`添加 ${providerName(vendor())} 账号`}
      confirm={failed() ? "重试" : asksCode() ? "继续" : "等待登录…"}
      busy={sending()}
      disabled={!failed() && !(asksCode() && code().trim().length > 0)}
      onConfirm={() => void proceed()}
      onClose={close}
    >
      <SheetCard>
        <SheetRow label="保存在">
          <Text class="text-[13px] text-muted-foreground">{accountLogin()?.hostName ?? ""}</Text>
        </SheetRow>
        <View class="gap-3 py-3">
          <Text class={`text-[13px] leading-[19px] ${failed() ? "text-status-error" : "text-foreground"}`}>
            {failed()
              ? `没有登录成功，账号没有变化。${status()?.error ?? ""}`
              : STEP_TEXT[state() as keyof typeof STEP_TEXT]}
          </Text>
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
              value={code()}
              onChange={(e) => code.set(e.value)}
              onSubmit={() => void proceed()}
              placeholder="粘贴代码"
              class={`${SHEET_INPUT} font-mono`}
            />
          </If>
          <If when={!failed() && status()?.url}>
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
