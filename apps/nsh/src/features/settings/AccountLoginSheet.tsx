import { LITERAL_TEXT } from "../../ui/literal-text";
import { fieldWidth } from "../../lib/phone";
import { cleanup, effect, Image, openUrl, signal, Text, View, WebView } from "nsh";
import { Button, Input } from "nsh/base";
import { t, type I18nKey } from "../../i18n";
import { parseAccountLoginError } from "../../lib/account-login-error";
import {
  clearDoubaoWebCookies,
  DOUBAO_WEBVIEW_ALLOW_NAVIGATION,
  hasDoubaoSessionCookie,
  parseDoubaoSessionMessage,
  readDoubaoWebCookies,
} from "../../lib/doubao-web-login";
import { providerName } from "../../lib/format";
import {
  accountLogin,
  beginAccountLogin,
  type LoginSheetWindow,
  organizingTopModels,
  renameMachineAccount,
  sendAccountLoginCode,
  stopAccountLogin,
  triggerOrganizeFavoriteModels,
} from "../../store/app-store";
import { CopyButton } from "../../ui/copy-button";
import { EngineMark, Icon } from "../../ui/icons";
import { Spinner } from "../../ui/loading";
import { SHEET_INPUT } from "../../ui/fields";
import { MacButton } from "../../ui/primitives";
import { FormSheet, SheetCard, SheetRow } from "../../ui/settings-parts";
import { accountVendorReportsQuota, isAccountVendor } from "../../../../../packages/shared/src/models/runner-accounts";

const DOUBAO_COOKIE_POLL_MS = 1_500;

const WAITING: Record<"starting" | "open-url" | "enter-code" | "scan" | "completed" | "failed" | "cancelled", I18nKey | null> = {
  starting: "accountLogin.state.starting",
  "open-url": "accountLogin.state.openUrl",
  "enter-code": "accountLogin.state.enterCode",
  scan: "accountLogin.state.scan",
  completed: null,
  failed: null,
  cancelled: "accountLogin.state.cancelled",
};

const OUTCOME: Record<"added" | "already-there" | "signed-in-again", I18nKey> = {
  added: "accountLogin.outcome.added",
  "already-there": "accountLogin.outcome.alreadyThere",
  "signed-in-again": "accountLogin.outcome.signedInAgain",
};

export function AccountLoginSheet(props: { window: LoginSheetWindow }) {
  const code = signal("");
  const customLabel = signal("");
  let submittedWebLoginId: string | null = null;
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
  const isWebQuota = () => login()?.mode === "web_quota";
  const webQuotaUrl = () =>
    isWebQuota() && state() === "scan" && !outcome() && !failed() ? (status()?.url ?? null) : null;
  const qrScanned = () =>
    state() === "scan" && (status()?.identity === "qr:scanned" || status()?.identity === "scanned");
  const spins = () =>
    !outcome() && !failed() && (checking() || state() === "starting" || state() === "open-url" || state() === "scan");
  const quotaFollows = () => {
    const key = vendor();
    return outcome()?.kind !== "already-there" && (!isAccountVendor(key) || accountVendorReportsQuota(key));
  };
  const repeated = () => outcome()?.kind === "already-there";
  const parsedError = () => (failed() ? parseAccountLoginError(status()?.error ?? "") : null);

  const submitDoubaoCookie = (loginId: string, cookie: string) => {
    if (submittedWebLoginId === loginId || login()?.loginId !== loginId) return;
    submittedWebLoginId = loginId;
    void sendAccountLoginCode(cookie);
    void clearDoubaoWebCookies();
  };

  const checkDoubaoCookies = async (loginId: string) => {
    if (submittedWebLoginId === loginId || login()?.loginId !== loginId) return;
    const cookie = await readDoubaoWebCookies();
    if (hasDoubaoSessionCookie(cookie)) {
      submitDoubaoCookie(loginId, cookie);
    }
  };

  effect(() => {
    const activeUrl = webQuotaUrl();
    const activeId = login()?.loginId ?? null;
    if (!activeUrl || !activeId) {
      submittedWebLoginId = null;
      return;
    }
    let cancelled = false;
    void clearDoubaoWebCookies();
    const timer = setInterval(() => {
      if (!cancelled) void checkDoubaoCookies(activeId);
    }, DOUBAO_COOKIE_POLL_MS);
    cleanup(() => {
      cancelled = true;
      clearInterval(timer);
    });
  });
  const line = () => {
    const result = outcome();
    if (result) {
      if (isWebQuota()) return t("accountLogin.webQuotaOutcome");
      return t(OUTCOME[result.kind], { name: result.name ?? t("accountLogin.unnamed", { provider: providerName(vendor()) }) });
    }
    if (failed()) {
      const parsed = parsedError();
      if (parsed?.kind === "google-verify") return t("accountLogin.verifyRequired");
      return t("accountLogin.failed", { error: parsed?.summary ?? status()?.error ?? "" });
    }
    if (qrScanned()) return t("accountLogin.state.scanned");
    if (state() === "scan" && isWebQuota()) return checking() ? t("accountLogin.state.webQuotaSaving") : t("accountLogin.state.webQuotaScan");
    const key = WAITING[state()];
    return checking() ? t("accountLogin.checking") : key ? t(key) : "";
  };

  const close = () => {
    if (isWebQuota()) void clearDoubaoWebCookies();
    code.set("");
    customLabel.set("");
    void stopAccountLogin();
  };
  const proceed = () => {
    const current = login();
    if (!current) return;
    if (outcome()) {
      const nextLabel = customLabel().trim();
      const targetAccountId = status()?.accountId;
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
      width={webQuotaUrl() ? 560 : undefined}
      icon={<EngineMark runtime={vendor()} size={22} />}
      title={isWebQuota()
        ? t("accountLogin.webQuotaTitle", { provider: providerName(vendor()) })
        : t("accountLogin.title", {
            action: login()?.accountId ? t("accountLogin.actionRelogin") : t("accountLogin.actionAdd"),
            provider: providerName(vendor()),
          })}
      confirm={outcome() ? t("accountLogin.confirmDone") : failed() ? t("accountLogin.confirmRetry") : t("accountLogin.confirmContinue")}
      busy={checking() || state() === "starting"}
      disabled={!outcome() && !failed() && !(asksCode() && code().trim().length > 0)}
      settled={outcome() !== null}
      onConfirm={proceed}
      onClose={close}
    >
      <SheetCard>
        <SheetRow label={t("accountLogin.savedOn")}>
          <Text class="text-[13px] text-muted-foreground">{login()?.hostName ?? ""}</Text>
        </SheetRow>
        <If when={!isWebQuota()}>
          <SheetRow label={t("accountLogin.aliasLabel")} hint={t("accountLogin.aliasHint")}>
            <Input
              testID="account-login-label"
              value={customLabel()}
              onChange={(e) => customLabel.set(e.value)}
              placeholder={t("accountLogin.aliasPlaceholder")}
              class={SHEET_INPUT}
              style={{ width: fieldWidth(210) }}
            />
          </SheetRow>
        </If>
        <View class="gap-3 py-3" style={{ minHeight: 140 }}>
          <View class="min-h-[19px] flex-row items-center gap-2">
            <If when={spins()}>
              <View testID="account-login-spinner">
                <Spinner size={14} />
              </View>
            </If>
            <If when={outcome()}>
              <Icon name={repeated() ? "info" : "check"} size={16} tone={repeated() ? "waiting" : "fg"} />
            </If>
            <Text
              testID={outcome() ? "account-login-outcome" : "account-login-line"}
              style={{ userSelect: "text" }}
              class={`min-w-0 flex-1 text-[13px] leading-[19px] ${
                failed() ? "text-status-error" : repeated() ? "text-status-waiting" : "text-foreground"
              }`}
            >
              {line()}
            </Text>
          </View>
          <If when={state() === "scan" && !outcome() && !failed()}>
            <View testID="account-login-scan-status" class="flex-row items-center justify-center gap-1.5">
              <Spinner size={11} />
              <Text class="text-[12px] text-muted-foreground">
                {isWebQuota()
                  ? checking()
                    ? t("accountLogin.state.webQuotaSaving")
                    : t("accountLogin.state.webQuotaWaiting")
                  : qrScanned()
                    ? t("accountLogin.state.scanned")
                    : t("accountLogin.state.waitingScan")}
              </Text>
            </View>
          </If>
          <If when={webQuotaUrl()}>
            {(url) => (
              <View
                class="w-full overflow-hidden rounded-[10px] border-[0.5px] border-hairline bg-background"
                style={{ height: 420, borderCurve: "continuous" }}
              >
                <WebView
                  testID="account-login-webview"
                  src={url()}
                  allowNavigation={DOUBAO_WEBVIEW_ALLOW_NAVIGATION}
                  scrollable
                  class="flex-1"
                  onLoad={() => {
                    const activeId = login()?.loginId;
                    if (activeId) void checkDoubaoCookies(activeId);
                  }}
                  onNavigationStateChange={() => {
                    const activeId = login()?.loginId;
                    if (activeId) void checkDoubaoCookies(activeId);
                  }}
                  onMessage={(e) => {
                    const activeId = login()?.loginId;
                    const cookie = parseDoubaoSessionMessage(e.data);
                    if (activeId && cookie) submitDoubaoCookie(activeId, cookie);
                  }}
                />
              </View>
            )}
          </If>
          <If when={failed() ? parsedError()?.actionUrl ?? null : null}>
            {(actionUrl) => (
              <View class="gap-2">
                <View class="flex-row flex-wrap items-center gap-2">
                  <MacButton
                    testID="account-login-verify-open"
                    variant="primary"
                    label={
                      parsedError()?.kind === "google-verify"
                        ? t("accountLogin.openVerification")
                        : t("accountLogin.openLink")
                    }
                    onPress={() => void openUrl(actionUrl())}
                  />
                  <CopyButton
                    testID="account-login-verify-copy"
                    showLabel
                    text={() => actionUrl()}
                    label={t("accountLogin.copyVerifyLink")}
                    copiedLabel={t("accountLogin.copiedLink")}
                  />
                </View>
                <Text
                  testID="account-login-verify-url"
                  class="font-mono text-[11px] text-muted-foreground"
                  style={{ numberOfLines: 1, textOverflow: "ellipsis-middle", userSelect: "text" }}
                >
                  {actionUrl()}
                </Text>
              </View>
            )}
          </If>
          <If when={outcome() && quotaFollows()}>
            <Text testID="account-login-quota-note" class="pl-6 text-[12px] text-muted-foreground">
              {t("accountLogin.quotaPending")}
            </Text>
          </If>
          <If when={outcome()?.kind === "added" && !isWebQuota()}>
            <View
              testID="account-login-organize-row"
              class="flex-row items-center justify-between gap-2.5 rounded-[10px] border-[0.5px] border-hairline bg-background px-3 py-2"
              style={{ borderCurve: "continuous" }}
            >
              <Text class="min-w-0 flex-1 text-[12px] leading-[17px] text-muted-foreground">
                {t("accountLogin.organizeHint")}
              </Text>
              <MacButton
                testID="account-login-organize-favorites"
                busy={organizingTopModels()}
                disabled={organizingTopModels()}
                label={organizingTopModels() ? t("models.organizing") : t("accountLogin.organizeCta")}
                onPress={() => {
                  void triggerOrganizeFavoriteModels();
                  close();
                }}
              />
            </View>
          </If>
          <If when={status()?.userCode}>
            {(userCode) => (
              <View class="flex-row items-center gap-2">
                <Text class="font-mono text-[18px] text-foreground" style={{ userSelect: "text" }}>
                  {userCode()}
                </Text>
                <CopyButton text={userCode} label={t("accountLogin.copyCode")} copiedLabel={t("accountLogin.copiedCode")} />
              </View>
            )}
          </If>
          <If when={status()?.qr && !webQuotaUrl()}>
            {(qr) => (
              <Image
                accessibilityLabel={t("accountLogin.qrLabel")}
                src={`data:image/png;base64,${qr()}`}
                class="self-center bg-white"
                style={{ width: 200, height: 200, borderRadius: 10 }}
              />
            )}
          </If>
          <If when={asksCode()}>
            <Input
              {...LITERAL_TEXT} testID="account-login-code"
              autoFocus
              disabled={checking()}
              value={code()}
              onChange={(e) => code.set(e.value)}
              onSubmit={proceed}
              placeholder={t("accountLogin.pasteCode")}
              class={`${SHEET_INPUT} font-mono ${checking() ? "opacity-60" : ""}`}
            />
          </If>
          <If when={(asksCode() || state() === "open-url") && status()?.url}>
            {(url) => (
              <View class="flex-row items-center gap-1.5">
                <Button testID="account-login-open" onPress={() => void openUrl(String(url()))} class="hover:opacity-70">
                  <Text class="text-[12px] text-muted-foreground underline">{t("accountLogin.reopenPage")}</Text>
                </Button>
                <CopyButton
                  testID="account-login-copy"
                  text={() => String(url())}
                  label={t("accountLogin.copyLink")}
                  copiedLabel={t("accountLogin.copiedLink")}
                />
              </View>
            )}
          </If>
        </View>
      </SheetCard>
    </FormSheet>
  );
}
