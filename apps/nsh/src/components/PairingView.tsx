import { type InputRef, type JSX, signal, Text, View } from "nsh";
import { Input, TitleBar } from "nsh/base";
import {
  connectAndBootstrap,
  connectionError,
  hostConfig,
  pairAndConnect,
  pairingBusy,
  signInAndConnect,
  tokenAndConnect,
  useThisComputer,
} from "../store/app-store";
import { loadLocalHostConfig } from "../api/http";
import { canUseThisComputer, ON_THIS_COMPUTER } from "../api/this-computer";
import type { SignInWay } from "../lib/sign-in";
import { InlineError } from "../ui/feedback";
import { SHEET_INPUT } from "../ui/fields";
import { CairnMark } from "../ui/icons";
import { MacButton, SegmentedControl } from "../ui/primitives";

const DEFAULT_DEVICE_NAME = "Cairn macOS";
const FORM_HEIGHT = 480;

interface WayCopy {
  id: SignInWay;
  label: string;
  lead: string;
  secret: string;
  placeholder: string;
}

const WAYS: readonly WayCopy[] = [
  { id: "password", label: "密码", lead: "用服务器的登录密码连接。", secret: "密码", placeholder: "服务器的登录密码" },
  { id: "code", label: "配对码", lead: "在服务器上运行 cairn pair，会得到一次性的配对码。", secret: "配对码", placeholder: "一次性配对码" },
  { id: "token", label: "设备令牌", lead: "用已经配对过的设备令牌连接。", secret: "设备令牌", placeholder: "粘贴设备令牌" },
];

function Field(props: { label: string; children?: JSX.Element }) {
  return (
    <View class="gap-1.5">
      <Text class="text-[13px] text-muted-foreground">{props.label}</Text>
      {props.children}
    </View>
  );
}

export function PairingView() {
  const wayId = signal<SignInWay>("password");
  const way = () => WAYS.find((w) => w.id === wayId())!;
  const server = signal(hostConfig()?.url ?? "");
  const returning = server().length > 0;
  const secrets = signal<Record<SignInWay, string>>({ password: "", code: "", token: "" });
  const secret = () => secrets()[wayId()];
  const setSecret = (value: string) => secrets.update((all) => ({ ...all, [wayId()]: value }));
  const deviceName = signal(DEFAULT_DEVICE_NAME);
  const ready = () => server().trim().length > 0 && secret().trim().length > 0;
  let serverField: InputRef | undefined;
  let secretField: InputRef | undefined;
  const savedLogin = signal(false);
  const starting = signal(false);
  const runHere = async () => {
    if (pairingBusy()) return;
    starting.set(true);
    await useThisComputer();
    starting.set(false);
  };
  void loadLocalHostConfig().then((found) => savedLogin.set(found !== null));

  const submit = async () => {
    if (pairingBusy()) return;
    if (!server().trim()) return serverField?.focus();
    if (!ready()) return secretField?.focus();
    const name = deviceName().trim() || DEFAULT_DEVICE_NAME;
    const connect = { password: signInAndConnect, code: pairAndConnect, token: tokenAndConnect }[wayId()];
    if (await connect(server(), secret(), name)) return;
    setSecret("");
    secretField?.focus();
  };

  return (
    <View testID="pairing-view" class="flex-1 bg-background">
      <TitleBar class="h-[48px] w-full" />
      <View class="flex-1 items-center justify-center px-6 pb-12">
        <View class="w-full max-w-[340px]" style={{ height: FORM_HEIGHT }}>
          <View class="items-center gap-3">
            <CairnMark size={36} tone="fg" />
            <Text class="text-[28px] font-medium tracking-tight leading-[35px] text-foreground">登录 Cairn</Text>
            <SegmentedControl
              testIDPrefix="pairing-mode"
              value={wayId()}
              options={WAYS}
              onChange={(id) => {
                connectionError.set(null);
                wayId.set(id as SignInWay);
                (server().trim() ? secretField : serverField)?.focus();
              }}
            />
            <Text class="text-center text-[13px] text-muted-foreground">{way().lead}</Text>
          </View>

          <View class="gap-3 pt-5">
            <Field label="服务器地址">
              <Input
                testID="pairing-url-input"
                autoFocus={!returning}
                ref={(r: InputRef) => {
                  serverField = r;
                }}
                value={server()}
                onChange={(e) => server.set(e.value)}
                placeholder="cairn.example.com"
                submitBehavior="submit"
                onSubmit={() => void submit()}
                class={SHEET_INPUT}
              />
            </Field>
            <Field label={way().secret}>
              <Input
                testID={`pairing-${wayId()}-input`}
                autoFocus={returning}
                ref={(r: InputRef) => {
                  secretField = r;
                }}
                value={secret()}
                onChange={(e) => setSecret(e.value)}
                masked={wayId() !== "code"}
                placeholder={way().placeholder}
                submitBehavior="submit"
                onSubmit={() => void submit()}
                class={SHEET_INPUT}
              />
            </Field>
            <If when={wayId() !== "token"}>
              <Field label="这台设备的名称">
                <Input
                  testID="pairing-device-input"
                  value={deviceName()}
                  onChange={(e) => deviceName.set(e.value)}
                  placeholder={DEFAULT_DEVICE_NAME}
                  submitBehavior="submit"
                  onSubmit={() => void submit()}
                  class={SHEET_INPUT}
                />
              </Field>
            </If>
          </View>

          <View class="gap-2 pt-5">
            <MacButton
              testID="pairing-submit-btn"
              variant="primary"
              class="h-[34px] rounded-[13px]"
              label="登录"
              busy={pairingBusy() && !starting()}
              disabled={!ready() || starting()}
              onPress={() => void submit()}
            />
            <If when={canUseThisComputer()}>
              <MacButton
                testID="pairing-this-computer-btn"
                class="h-[34px] rounded-[13px]"
                label={starting() ? "正在启动…" : `没有服务器，直接在${ON_THIS_COMPUTER}使用`}
                busy={starting()}
                disabled={pairingBusy() && !starting()}
                onPress={() => void runHere()}
              />
            </If>
            <If when={savedLogin()}>
              <MacButton
                testID="pairing-saved-btn"
                class="h-[34px] rounded-[13px]"
                label="用这台电脑上已保存的登录"
                onPress={() => void connectAndBootstrap()}
              />
            </If>
            <If when={Boolean(connectionError())}>
              <InlineError testID="pairing-connection-error" message={connectionError() ?? ""} />
            </If>
          </View>
        </View>
      </View>
    </View>
  );
}
