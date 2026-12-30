import { LITERAL_TEXT } from "../../ui/literal-text";
import { fieldWidth } from "../../lib/phone";
import { collectPairingOrigins } from "../../lib/remote-url";
import { Image, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import { t, type I18nKey } from "../../i18n";
import { encodeQr, qrPathData } from "../../../../../packages/shared/src/ui-tokens/qr-code";
import { buildHostPairingLink } from "../../../../../packages/shared/src/protocol/e2ee-relay/relay-protocol";
import {
  addSecret,
  addSlack,
  changeSecretValue,
  createPairingCode,
  globalInstructions,
  hostConfig,
  openWechatLogin,
  pairingCode,
  secretBeingChanged,
  secretFormOpen,
  slackFormOpen,
  storeGlobalInstructions,
  wechatLogin,
} from "../../store/app-store";
import { CopyButton } from "../../ui/copy-button";
import { AppBrandTile, Icon } from "../../ui/icons";
import { PopUpButton, SettingsIconBadge } from "../../ui/primitives";
import { SHEET_INPUT } from "../../ui/fields";
import { FormSheet, SheetCard, SheetRow } from "../../ui/settings-parts";

const FIELD = { width: fieldWidth(280) };
const SECRET_NAME = /^[A-Z_][A-Z0-9_]*$/;

type Delivery = "plaintext" | "http";
const DELIVERIES: Record<Delivery, { labelKey: I18nKey; hintKey: I18nKey; icon: string }> = {
  plaintext: { labelKey: "connect.delivery.plaintext.label", hintKey: "connect.delivery.plaintext.hint", icon: "terminal" },
  http: { labelKey: "connect.delivery.http.label", hintKey: "connect.delivery.http.hint", icon: "globe" },
};

function SecretSheet() {
  const name = signal("");
  const value = signal("");
  const description = signal("");
  const delivery = signal<Delivery>("plaintext");
  const origin = signal("");
  const header = signal("Authorization");
  const template = signal("Bearer {secret}");
  const saving = signal(false);

  const close = () => {
    for (const field of [name, value, description, origin]) field.set("");
    header.set("Authorization");
    template.set("Bearer {secret}");
    delivery.set("plaintext");
    secretFormOpen.set(false);
  };
  const ready = () =>
    SECRET_NAME.test(name()) &&
    value().length > 0 &&
    (delivery() === "plaintext" ||
      (origin().trim().startsWith("https://") && header().trim().length > 0 && template().includes("{secret}")));
  const submit = async () => {
    if (!ready() || saving()) return;
    saving.set(true);
    const saved = await addSecret({
      name: name(),
      value: value(),
      description: description().trim() || undefined,
      delivery: delivery(),
      ...(delivery() === "http"
        ? { http: { origin: origin().trim().replace(/\/+$/, ""), header: header().trim(), template: template() } }
        : {}),
    });
    saving.set(false);
    if (saved) close();
  };

  return (
    <FormSheet
      testID="secret-sheet"
      open={secretFormOpen()}
      icon={<SettingsIconBadge icon="key" size={24} />}
      title={t("connect.secretAddTitle")}
      confirm={saving() ? t("connect.saving") : t("connect.save")}
      busy={saving()}
      disabled={!ready()}
      onConfirm={() => void submit()}
      onClose={close}
    >
      <View class="gap-3">
      <SheetCard>
        <SheetRow label={t("connect.secretNameLabel")} hint={t("connect.secretNameHint")}>
          <Input
            {...LITERAL_TEXT} testID="secret-name"
            autoFocus
            value={name()}
            onChange={(e) => name.set(e.value.toUpperCase().replace(/[\s-]/g, "_"))}
            placeholder="OPENAI_API_KEY"
            class={`${SHEET_INPUT} font-mono`}
            style={FIELD}
          />
        </SheetRow>
        <SheetRow label={t("connect.secretValueLabel")} hint={t("connect.secretValueHint")}>
          <Input {...LITERAL_TEXT} testID="secret-value" masked value={value()} onChange={(e) => value.set(e.value)} class={SHEET_INPUT} style={FIELD} />
        </SheetRow>
      </SheetCard>
      <SheetCard>
        <SheetRow label={t("connect.deliveryLabel")} hint={t(DELIVERIES[delivery()].hintKey)}>
          <PopUpButton
            testID="secret-delivery"
            accessibilityLabel={t("connect.deliveryLabel")}
            look="field"
            icon={<Icon name={DELIVERIES[delivery()].icon} tone="fg" />}
            value={t(DELIVERIES[delivery()].labelKey)}
            items={() =>
              (["plaintext", "http"] as const).map((id) => ({
                label: t(DELIVERIES[id].labelKey),
                checked: delivery() === id,
                onSelect: () => delivery.set(id),
              }))
            }
          />
        </SheetRow>
        <If when={delivery() === "http"}>
          <SheetRow label={t("connect.websiteLabel")}>
            <Input
              {...LITERAL_TEXT} testID="secret-origin"
              value={origin()}
              onChange={(e) => origin.set(e.value)}
              placeholder="https://api.example.com"
              class={SHEET_INPUT}
              style={FIELD}
            />
          </SheetRow>
          <SheetRow label={t("connect.headerLabel")}>
            <Input {...LITERAL_TEXT} testID="secret-header" value={header()} onChange={(e) => header.set(e.value)} class={SHEET_INPUT} style={FIELD} />
          </SheetRow>
          <SheetRow label={t("connect.formatLabel")} hint={t("connect.formatHint")}>
            <Input {...LITERAL_TEXT} testID="secret-template" value={template()} onChange={(e) => template.set(e.value)} class={SHEET_INPUT} style={FIELD} />
          </SheetRow>
        </If>
      </SheetCard>
      <SheetCard>
        <SheetRow label={t("connect.descriptionLabel")} hint={t("connect.optional")}>
          <Input
            testID="secret-description"
            value={description()}
            onChange={(e) => description.set(e.value)}
            placeholder={t("connect.descriptionPlaceholder")}
            class={SHEET_INPUT}
            style={FIELD}
          />
        </SheetRow>
      </SheetCard>
      </View>
    </FormSheet>
  );
}

function SecretValueSheet() {
  const value = signal("");
  const saving = signal(false);
  const close = () => {
    value.set("");
    secretBeingChanged.set(null);
  };
  const submit = async () => {
    const target = secretBeingChanged();
    if (!target || !value() || saving()) return;
    saving.set(true);
    const saved = await changeSecretValue(target.id, value());
    saving.set(false);
    if (saved) close();
  };
  return (
    <FormSheet
      testID="secret-value-sheet"
      open={secretBeingChanged() !== null}
      icon={<SettingsIconBadge icon="key" size={24} />}
      title={t("connect.secretReplaceTitle", { name: secretBeingChanged()?.name ?? "" })}
      confirm={saving() ? t("connect.saving") : t("connect.save")}
      busy={saving()}
      disabled={!value()}
      onConfirm={() => void submit()}
      onClose={close}
    >
      <SheetCard>
        <SheetRow label={t("connect.newValueLabel")}>
          <Input
            {...LITERAL_TEXT} testID="secret-new-value"
            autoFocus
            masked
            value={value()}
            onChange={(e) => value.set(e.value)}
            onSubmit={() => void submit()}
            class={SHEET_INPUT}
            style={FIELD}
          />
        </SheetRow>
      </SheetCard>
    </FormSheet>
  );
}

function PairingSheet() {
  const pickedOrigin = signal("");
  const minutes = () => Math.max(1, Math.round(((pairingCode()?.expiresAt ?? 0) - Date.now()) / 60_000));
  const candidates = () => {
    const info = pairingCode();
    return collectPairingOrigins({
      serverUrl: info?.serverUrl,
      routes: info?.routes,
      hostUrl: hostConfig()?.url,
    });
  };
  const activeCandidate = () =>
    candidates().find((c) => c.origin === pickedOrigin()) ?? candidates()[0] ?? null;
  const activeUrl = () => activeCandidate()?.origin ?? "";
  const pairLink = () => {
    const info = pairingCode();
    const url = activeUrl();
    if (!info || !url) return "";
    if (
      info.hostPairingLink &&
      info.serverUrl &&
      url === info.serverUrl.trim().replace(/\/+$/, "")
    ) {
      return info.hostPairingLink;
    }
    try {
      return buildHostPairingLink({
        url,
        code: info.code,
        environmentId: info.environmentId ?? "default",
        ...(info.relayUrl ? { relayUrl: info.relayUrl } : {}),
      });
    } catch {
      return "";
    }
  };
  const close = () => {
    pickedOrigin.set("");
    pairingCode.set(null);
  };
  return (
    <FormSheet
      testID="pairing-sheet"
      open={pairingCode() !== null}
      icon={<SettingsIconBadge icon="globe" size={24} />}
      title={t("connect.addDeviceTitle")}
      confirm={t("connect.regenerate")}
      onConfirm={() => {
        pickedOrigin.set("");
        void createPairingCode();
      }}
      onClose={close}
    >
      <View class="gap-3">
        <If when={pairLink() !== ""}>
          <SheetCard>
            <View class="items-center gap-2.5 py-4">
              <Image
                testID="pairing-qr"
                accessibilityLabel={t("connect.pairQrLabel")}
                src={qrImage(pairLink())}
                style={{ width: 176, height: 176, borderRadius: 10 }}
              />
              <Text class="text-[12px] text-muted-foreground">{t("connect.pairScanHint")}</Text>
              <CopyButton
                testID="pairing-copy-link"
                text={() => pairLink()}
                label={t("connect.copyPairLink")}
                copiedLabel={t("connect.copiedPairLink")}
              />
            </View>
          </SheetCard>
        </If>
        <If when={activeUrl() === ""}>
          <SheetCard>
            <View testID="pairing-no-remote-url" class="gap-1 py-3">
              <Text class="text-[13px] font-medium text-foreground">{t("connect.pairNoRemoteUrl")}</Text>
              <Text class="text-[12px] leading-[17px] text-muted-foreground">{t("connect.pairNoRemoteUrlHint")}</Text>
            </View>
          </SheetCard>
        </If>
        <SheetCard>
          <If when={activeUrl() !== ""}>
            <SheetRow label={t("connect.serverUrlLabel")}>
              <If
                when={candidates().length > 1}
                else={
                  <Text testID="pairing-server-url" class="font-mono text-[12px] text-foreground" style={{ userSelect: "text" }}>
                    {activeUrl()}
                  </Text>
                }
              >
                <PopUpButton
                  testID="pairing-origin-picker"
                  accessibilityLabel={t("connect.pairOriginPickerLabel")}
                  look="field"
                  value={activeUrl()}
                  items={() =>
                    candidates().map((c) => ({
                      label: `${c.label} · ${c.origin}`,
                      checked: c.origin === activeUrl(),
                      onSelect: () => pickedOrigin.set(c.origin),
                    }))
                  }
                />
              </If>
              <CopyButton text={() => activeUrl()} label={t("connect.copyUrl")} copiedLabel={t("connect.copiedUrl")} />
            </SheetRow>
          </If>
          <If when={Boolean(pairingCode()?.relayUrl)}>
            <SheetRow label={t("connect.relayUrlLabel")}>
              <Text testID="pairing-relay-url" class="font-mono text-[12px] text-foreground" style={{ userSelect: "text" }}>
                {pairingCode()?.relayUrl ?? ""}
              </Text>
            </SheetRow>
          </If>
          <SheetRow label={t("connect.pairCodeLabel")} hint={t("connect.pairCodeHint", { minutes: minutes() })}>
            <Text testID="pairing-code" class="font-mono text-[14px] text-foreground" style={{ userSelect: "text" }}>
              {pairingCode()?.code ?? ""}
            </Text>
            <CopyButton text={() => pairingCode()?.code ?? ""} label={t("connect.copyPairCode")} copiedLabel={t("connect.copiedPairCode")} />
          </SheetRow>
        </SheetCard>
      </View>
    </FormSheet>
  );
}

function SlackSheet() {
  const appToken = signal("");
  const botToken = signal("");
  const saving = signal(false);
  const close = () => {
    appToken.set("");
    botToken.set("");
    slackFormOpen.set(false);
  };
  const ready = () => appToken().trim().length > 0 && botToken().trim().length > 0;
  const submit = async () => {
    if (!ready() || saving()) return;
    saving.set(true);
    const saved = await addSlack({ appToken: appToken().trim(), botToken: botToken().trim() });
    saving.set(false);
    if (saved) close();
  };
  return (
    <FormSheet
      testID="slack-sheet"
      open={slackFormOpen()}
      icon={<AppBrandTile slug="slack" name="Slack" size={24} />}
      title={t("connect.slackTitle")}
      confirm={saving() ? t("connect.connecting") : t("connect.connect")}
      busy={saving()}
      disabled={!ready()}
      onConfirm={() => void submit()}
      onClose={close}
    >
      <SheetCard>
        <SheetRow label="App Token" hint={t("connect.slackAppTokenHint")}>
          <Input {...LITERAL_TEXT} testID="slack-app-token" autoFocus masked value={appToken()} onChange={(e) => appToken.set(e.value)} class={SHEET_INPUT} style={FIELD} />
        </SheetRow>
        <SheetRow label="Bot Token" hint={t("connect.slackBotTokenHint")}>
          <Input {...LITERAL_TEXT} testID="slack-bot-token" masked value={botToken()} onChange={(e) => botToken.set(e.value)} class={SHEET_INPUT} style={FIELD} />
        </SheetRow>
      </SheetCard>
    </FormSheet>
  );
}

function qrImage(text: string): string {
  const matrix = encodeQr(text);
  const span = matrix.size + 8;
  return `data:image/svg+xml,${encodeURIComponent(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="-4 -4 ${span} ${span}" shape-rendering="crispEdges"><rect x="-4" y="-4" width="${span}" height="${span}" fill="white"/><path d="${qrPathData(matrix)}" fill="black"/></svg>`,
  )}`;
}

function WechatSheet() {
  return (
    <FormSheet
      testID="wechat-sheet"
      open={wechatLogin() !== null}
      icon={<AppBrandTile slug="wechat" name={t("connect.wechatName")} size={24} />}
      title={t("connect.wechatTitle")}
      confirm={t("connect.wechatRefresh")}
      onConfirm={() => void openWechatLogin()}
      onClose={() => wechatLogin.set(null)}
    >
      <SheetCard>
        <View class="items-center gap-3 py-5">
          <If when={wechatLogin()}>
            {(login) => (
              <Image
                testID="wechat-qr"
                accessibilityLabel={t("connect.wechatQrLabel")}
                src={qrImage(login().qr)}
                class={login().expired ? "opacity-20" : ""}
                style={{ width: 200, height: 200, borderRadius: 10 }}
              />
            )}
          </If>
          <Text class="text-[12px] text-muted-foreground">
            {wechatLogin()?.expired ? t("connect.wechatExpired") : t("connect.wechatScanHint")}
          </Text>
        </View>
      </SheetCard>
    </FormSheet>
  );
}

function InstructionsSheet() {
  const edited = signal<string | null>(null);
  const saving = signal(false);
  const text = () => edited() ?? globalInstructions()?.text ?? "";
  const close = () => {
    edited.set(null);
    globalInstructions.set(null);
  };
  const submit = async () => {
    if (saving()) return;
    saving.set(true);
    const saved = await storeGlobalInstructions(text());
    saving.set(false);
    if (saved) close();
  };
  return (
    <FormSheet
      testID="instructions-sheet"
      open={globalInstructions() !== null}
      width={640}
      icon={<SettingsIconBadge icon="file-text" size={24} />}
      title={t("connect.globalInstructionsTitle")}
      confirm={saving() ? t("connect.saving") : t("connect.save")}
      busy={saving()}
      disabled={edited() === null || edited() === globalInstructions()?.text}
      onConfirm={() => void submit()}
      onClose={close}
    >
      <View class="gap-2">
        <View class="rounded-[14px] bg-card p-3" style={{ borderCurve: "continuous" }}>
          <Input
            testID="instructions-text"
            multiline
            autoFocus
            value={text()}
            onChange={(e) => edited.set(e.value)}
            placeholder={t("connect.globalInstructionsPlaceholder")}
            class="h-[320px] font-mono text-[12px] leading-[18px] text-foreground"
          />
        </View>
        <If when={(globalInstructions()?.conflicts ?? 0) > 0}>
          <Text class="px-1 text-[12px] text-status-waiting">
            {t("connect.globalInstructionsConflicts", { count: globalInstructions()?.conflicts ?? 0 })}
          </Text>
        </If>
      </View>
    </FormSheet>
  );
}

import { ServerConnectionSheet } from "./ServerConnectionSheet";

export function ConnectSheets() {
  return (
    <>
      <SecretSheet />
      <SecretValueSheet />
      <PairingSheet />
      <ServerConnectionSheet />
      <SlackSheet />
      <WechatSheet />
      <InstructionsSheet />
    </>
  );
}
