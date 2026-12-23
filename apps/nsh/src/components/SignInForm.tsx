import { type InputRef, type JSX, signal, Text, View } from "nsh";
import { Input } from "nsh/base";
import { connectionError, pairingBusy, type SignIn } from "../store/app-store";
import type { SignInWay } from "../lib/sign-in";
import { SHEET_INPUT } from "../ui/fields";
import { MacButton, SegmentedControl } from "../ui/primitives";
import { SheetButton } from "../ui/settings-parts";

const DEFAULT_DEVICE_NAME = "Cairn macOS";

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

export function SignInForm(props: {
  url?: string;
  label: string;
  buttonClass?: string;
  onSubmit: (signIn: SignIn) => Promise<boolean>;
  onCancel?: () => void;
}) {
  const wayId = signal<SignInWay>("password");
  const way = () => WAYS.find((w) => w.id === wayId())!;
  const server = signal(props.url ?? "");
  const returning = server().length > 0;
  const secrets = signal<Record<SignInWay, string>>({ password: "", code: "", token: "" });
  const secret = () => secrets()[wayId()];
  const setSecret = (value: string) => secrets.update((all) => ({ ...all, [wayId()]: value }));
  const deviceName = signal(DEFAULT_DEVICE_NAME);
  const ready = () => server().trim().length > 0 && secret().trim().length > 0;
  let serverField: InputRef | undefined;
  let secretField: InputRef | undefined;

  const submit = async () => {
    if (pairingBusy()) return;
    if (!server().trim()) return serverField?.focus();
    if (!ready()) return secretField?.focus();
    const signIn = { way: wayId(), url: server(), secret: secret(), deviceName: deviceName().trim() || DEFAULT_DEVICE_NAME };
    if (await props.onSubmit(signIn)) return;
    setSecret("");
    secretField?.focus();
  };

  return (
    <View class="gap-4">
      <View class={props.onCancel ? "gap-2" : "items-center gap-2"}>
        <View
          class={`rounded-[12px] bg-foreground/[0.05] p-[2px] ${props.onCancel ? "self-start" : "self-center"}`}
          style={{ borderCurve: "continuous" }}
        >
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
        </View>
        <Text class="text-[12.5px] leading-[18px] text-muted-foreground">{way().lead}</Text>
      </View>

      <View class="gap-3">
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
      </View>

      <If when={Boolean(connectionError())}>
        <Text testID="pairing-connection-error" role="alert" class="text-[12.5px] leading-[17px] text-status-error">
          {connectionError()}
        </Text>
      </If>

      <If when={!props.onCancel}>
        <MacButton
          testID="pairing-submit-btn"
          variant="primary"
          class={props.buttonClass}
          label={props.label}
          busy={pairingBusy()}
          disabled={!ready()}
          onPress={() => void submit()}
        />
      </If>
      <If when={props.onCancel}>
        <View class="flex-row items-center justify-end gap-2 border-t-[0.5px] border-hairline pt-4">
          <SheetButton testID="pairing-cancel-btn" label="取消" onPress={() => props.onCancel?.()} />
          <SheetButton
            testID="pairing-submit-btn"
            label={props.label}
            primary
            keys="⌘ ↩"
            busy={pairingBusy()}
            disabled={!ready()}
            onPress={() => void submit()}
          />
        </View>
      </If>
    </View>
  );
}
