import { Image, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import { encodeQr, qrPathData } from "../../../../packages/shared/src/qr-code";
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
} from "../store/app-store";
import { CopyButton } from "../ui/copy-button";
import { AppBrandTile, Icon } from "../ui/icons";
import { PopUpButton, SettingsIconBadge } from "../ui/primitives";
import { SHEET_INPUT, SHEET_TEXTAREA } from "../ui/fields";
import { FormSheet, SheetButton, SheetCard, SheetRow } from "../ui/settings-parts";

const FIELD = { width: 280 };
const SECRET_NAME = /^[A-Z_][A-Z0-9_]*$/;

type Delivery = "plaintext" | "http";
const DELIVERIES: Record<Delivery, { label: string; hint: string; icon: string }> = {
  plaintext: { label: "环境变量", hint: "任务里的程序直接读取", icon: "terminal" },
  http: { label: "HTTP 请求头", hint: "只加到指定网站的请求里", icon: "globe" },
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
      title="新增密钥"
      confirm={saving() ? "保存中…" : "保存"}
      busy={saving()}
      disabled={!ready()}
      onConfirm={() => void submit()}
      onClose={close}
    >
      <View class="gap-3">
      <SheetCard>
        <SheetRow label="名称" hint="大写字母、数字和下划线">
          <Input
            testID="secret-name"
            autoFocus
            value={name()}
            onChange={(e) => name.set(e.value.toUpperCase().replace(/[\s-]/g, "_"))}
            placeholder="OPENAI_API_KEY"
            class={`${SHEET_INPUT} font-mono`}
            style={FIELD}
          />
        </SheetRow>
        <SheetRow label="值" hint="加密保存在服务器，之后不再显示">
          <Input testID="secret-value" masked value={value()} onChange={(e) => value.set(e.value)} class={SHEET_INPUT} style={FIELD} />
        </SheetRow>
      </SheetCard>
      <SheetCard>
        <SheetRow label="使用方式" hint={DELIVERIES[delivery()].hint}>
          <PopUpButton
            testID="secret-delivery"
            accessibilityLabel="使用方式"
            look="field"
            icon={<Icon name={DELIVERIES[delivery()].icon} tone="fg" />}
            value={DELIVERIES[delivery()].label}
            items={() =>
              (["plaintext", "http"] as const).map((id) => ({
                label: DELIVERIES[id].label,
                checked: delivery() === id,
                onSelect: () => delivery.set(id),
              }))
            }
          />
        </SheetRow>
        <If when={delivery() === "http"}>
          <SheetRow label="网站">
            <Input
              testID="secret-origin"
              value={origin()}
              onChange={(e) => origin.set(e.value)}
              placeholder="https://api.example.com"
              class={SHEET_INPUT}
              style={FIELD}
            />
          </SheetRow>
          <SheetRow label="请求头">
            <Input testID="secret-header" value={header()} onChange={(e) => header.set(e.value)} class={SHEET_INPUT} style={FIELD} />
          </SheetRow>
          <SheetRow label="格式" hint="{secret} 会换成密钥">
            <Input testID="secret-template" value={template()} onChange={(e) => template.set(e.value)} class={SHEET_INPUT} style={FIELD} />
          </SheetRow>
        </If>
      </SheetCard>
      <SheetCard>
        <SheetRow label="说明" hint="可选">
          <Input
            testID="secret-description"
            value={description()}
            onChange={(e) => description.set(e.value)}
            placeholder="用来做什么"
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
      title={`更换 ${secretBeingChanged()?.name ?? ""}`}
      confirm={saving() ? "保存中…" : "保存"}
      busy={saving()}
      disabled={!value()}
      onConfirm={() => void submit()}
      onClose={close}
    >
      <SheetCard>
        <SheetRow label="新的值">
          <Input
            testID="secret-new-value"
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
  const minutes = () => Math.max(1, Math.round(((pairingCode()?.expiresAt ?? 0) - Date.now()) / 60_000));
  return (
    <FormSheet
      testID="pairing-sheet"
      open={pairingCode() !== null}
      icon={<SettingsIconBadge icon="globe" size={24} />}
      title="添加设备"
      settled
      confirm="完成"
      footer={<SheetButton testID="pairing-renew" label="换一个配对码" onPress={() => void createPairingCode()} />}
      onConfirm={() => pairingCode.set(null)}
      onClose={() => pairingCode.set(null)}
    >
      <SheetCard>
        <SheetRow label="服务器地址">
          <Text class="font-mono text-[12px] text-foreground" style={{ userSelect: "text" }}>
            {hostConfig()?.url ?? ""}
          </Text>
          <CopyButton text={() => hostConfig()?.url ?? ""} label="复制地址" copiedLabel="已复制地址" />
        </SheetRow>
        <SheetRow label="配对码" hint={`${minutes()} 分钟内有效，只能用一次`}>
          <Text testID="pairing-code" class="font-mono text-[14px] text-foreground" style={{ userSelect: "text" }}>
            {pairingCode()?.code ?? ""}
          </Text>
          <CopyButton text={() => pairingCode()?.code ?? ""} label="复制配对码" copiedLabel="已复制配对码" />
        </SheetRow>
      </SheetCard>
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
      title="连接 Slack"
      confirm={saving() ? "连接中…" : "连接"}
      busy={saving()}
      disabled={!ready()}
      onConfirm={() => void submit()}
      onClose={close}
    >
      <SheetCard>
        <SheetRow label="App Token" hint="以 xapp- 开头">
          <Input testID="slack-app-token" autoFocus masked value={appToken()} onChange={(e) => appToken.set(e.value)} class={SHEET_INPUT} style={FIELD} />
        </SheetRow>
        <SheetRow label="Bot Token" hint="以 xoxb- 开头">
          <Input testID="slack-bot-token" masked value={botToken()} onChange={(e) => botToken.set(e.value)} class={SHEET_INPUT} style={FIELD} />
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
      icon={<AppBrandTile slug="wechat" name="微信" size={24} />}
      title="连接微信"
      confirm={wechatLogin()?.expired ? "换一个二维码" : undefined}
      onConfirm={() => void openWechatLogin()}
      onClose={() => wechatLogin.set(null)}
    >
      <SheetCard>
        <View class="items-center gap-3 py-5">
          <If when={wechatLogin()}>
            {(login) => (
              <Image
                testID="wechat-qr"
                accessibilityLabel="微信登录二维码"
                src={qrImage(login().qr)}
                class={login().expired ? "opacity-20" : ""}
                style={{ width: 200, height: 200, borderRadius: 10 }}
              />
            )}
          </If>
          <Text class="text-[12px] text-muted-foreground">
            {wechatLogin()?.expired ? "二维码已过期，请换一个" : "用手机微信扫码，确认后会自动连接"}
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
      title="全局指令"
      confirm={saving() ? "保存中…" : "保存"}
      busy={saving()}
      disabled={edited() === null || edited() === globalInstructions()?.text}
      onConfirm={() => void submit()}
      onClose={close}
    >
      <View class="gap-2">
        <Input
          testID="instructions-text"
          multiline
          autoFocus
          value={text()}
          onChange={(e) => edited.set(e.value)}
          placeholder="每个任务都会先读到这里的内容"
          class={`h-[320px] font-mono ${SHEET_TEXTAREA}`}
        />
        <If when={(globalInstructions()?.conflicts ?? 0) > 0}>
          <Text class="px-1 text-[12px] text-status-waiting">
            有 {globalInstructions()?.conflicts} 台电脑上的内容和这里不同
          </Text>
        </If>
      </View>
    </FormSheet>
  );
}

export function ConnectSheets() {
  return (
    <>
      <SecretSheet />
      <SecretValueSheet />
      <PairingSheet />
      <SlackSheet />
      <WechatSheet />
      <InstructionsSheet />
    </>
  );
}
