import { LITERAL_TEXT } from "../../ui/literal-text";
import { defaultDeviceName } from "../../lib/platform/index";
import { effect, type InputRef, type JSX, signal, Text, untracked, View } from "nsh";
import { Input } from "nsh/base";
import { t, type I18nKey } from "../../i18n";
import { connectionError, pairingBusy, type SignIn } from "../../store/app-store";
import type { SignInWay } from "../../lib/sign-in";
import { useFallibleAction } from "../../ui/fallible-action";
import { InlineError } from "../../ui/feedback";
import { SHEET_INPUT } from "../../ui/fields";
import { MacButton, SegmentedControl } from "../../ui/primitives";
import { SheetCard, SheetFooter, SheetRow } from "../../ui/settings-parts";

const ROW_INPUT_WIDTH = 260;
const DEFAULT_DEVICE_NAME = defaultDeviceName();

interface WayCopy {
  id: SignInWay;
  labelKey: I18nKey;
  leadKey: I18nKey;
  secretKey: I18nKey;
  placeholderKey: I18nKey;
}

const WAY_DEFS: readonly WayCopy[] = [
  { id: "password", labelKey: "signIn.password.label", leadKey: "signIn.password.lead", secretKey: "signIn.password.label", placeholderKey: "signIn.password.placeholder" },
  { id: "code", labelKey: "signIn.code.label", leadKey: "signIn.code.lead", secretKey: "signIn.code.label", placeholderKey: "signIn.code.placeholder" },
  { id: "token", labelKey: "signIn.token.label", leadKey: "signIn.token.lead", secretKey: "signIn.token.label", placeholderKey: "signIn.token.placeholder" },
];

const signInWays = () => WAY_DEFS.map((w) => ({
  id: w.id,
  label: t(w.labelKey),
  lead: t(w.leadKey),
  secret: t(w.secretKey),
  placeholder: t(w.placeholderKey),
}));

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
  onUrlChange?: (url: string) => void;
  label: string;
  buttonClass?: string;
  onSubmit: (signIn: SignIn) => Promise<boolean>;
  onCancel?: () => void;
}) {
  const wayId = signal<SignInWay>("password");
  const way = () => signInWays().find((w) => w.id === wayId())!;
  const server = signal(props.url ?? "");
  effect(() => {
    const external = props.url;
    if (external !== undefined && external !== untracked(server)) {
      server.set(external);
    }
  });
  const returning = server().length > 0;
  const secrets = signal<Record<SignInWay, string>>({ password: "", code: "", token: "" });
  const secret = () => secrets()[wayId()];
  const setSecret = (value: string) => secrets.update((all) => ({ ...all, [wayId()]: value }));
  const deviceName = signal(DEFAULT_DEVICE_NAME);
  const submitAction = useFallibleAction({ resetOn: () => wayId() });
  const busy = () => pairingBusy() || submitAction.pending();
  const errorMessage = () => connectionError() ?? submitAction.error();
  const ready = () => server().trim().length > 0 && secret().trim().length > 0;
  let serverField: InputRef | undefined;
  let secretField: InputRef | undefined;

  const submit = async () => {
    if (busy()) return;
    if (!server().trim()) return serverField?.focus();
    if (!ready()) return secretField?.focus();
    const signIn = { way: wayId(), url: server(), secret: secret(), deviceName: deviceName().trim() || DEFAULT_DEVICE_NAME };
    let signedIn = false;
    await submitAction.run(async () => {
      signedIn = await props.onSubmit(signIn);
    });
    if (signedIn) return;
    setSecret("");
    secretField?.focus();
  };

  const width = () => (props.onCancel ? { width: ROW_INPUT_WIDTH } : undefined);
  const ways = () => (
    <SegmentedControl
      testIDPrefix="pairing-mode"
      value={wayId()}
      options={signInWays()}
      onChange={(id) => {
        connectionError.set(null);
        submitAction.clearError();
        wayId.set(id as SignInWay);
        (server().trim() ? secretField : serverField)?.focus();
      }}
    />
  );
  const serverInput = () => (
    <Input
      {...LITERAL_TEXT} testID="pairing-url-input"
      autoFocus={!returning}
      ref={(r: InputRef) => {
        serverField = r;
      }}
      value={server()}
      onChange={(e) => { server.set(e.value); props.onUrlChange?.(e.value); }}
      placeholder="cairn.example.com"
      submitBehavior="submit"
      onSubmit={() => void submit()}
      class={SHEET_INPUT}
      style={width()}
    />
  );
  const deviceInput = () => (
    <Input
      testID="pairing-device-input"
      value={deviceName()}
      onChange={(e) => deviceName.set(e.value)}
      placeholder={DEFAULT_DEVICE_NAME}
      submitBehavior="submit"
      onSubmit={() => void submit()}
      class={SHEET_INPUT}
      style={width()}
    />
  );
  const secretInput = () => (
    <Input
      {...LITERAL_TEXT} testID={`pairing-${wayId()}-input`}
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
      style={width()}
    />
  );
  const problem = () => (
    <If when={errorMessage()}>
      {(message) => <InlineError testID="pairing-connection-error" compact message={message()} />}
    </If>
  );

  return (
    <View>
      <If when={props.onCancel}>
        <SheetCard>
          <SheetRow label={t("signIn.serverUrl")}>{serverInput()}</SheetRow>
          <SheetRow label={t("signIn.method")} hint={way().lead}>{ways()}</SheetRow>
          <SheetRow label={way().secret}>{secretInput()}</SheetRow>
          <If when={wayId() !== "token"}>
            <SheetRow label={t("signIn.deviceName")}>{deviceInput()}</SheetRow>
          </If>
        </SheetCard>
        <SheetFooter
          testID="pairing"
          leading={problem()}
          confirm={props.label}
          busy={busy()}
          disabled={!ready()}
          onConfirm={() => void submit()}
          onCancel={props.onCancel}
        />
      </If>
      <If when={!props.onCancel}>
        <View class="items-center gap-3">
          {ways()}
          <Text class="text-center text-[13px] text-muted-foreground">{way().lead}</Text>
        </View>
        <View class="gap-3 pt-5">
          <Field label={t("signIn.serverUrl")}>{serverInput()}</Field>
          <If when={wayId() !== "token"}>
            <Field label={t("signIn.deviceName")}>{deviceInput()}</Field>
          </If>
          <Field label={way().secret}>{secretInput()}</Field>
        </View>
        <View class="min-h-[28px] justify-center py-1.5">{problem()}</View>
        <MacButton
          testID="pairing-confirm"
          variant="primary"
          class={props.buttonClass}
          label={props.label}
          busy={busy()}
          disabled={!ready()}
          onPress={() => void submit()}
        />
      </If>
    </View>
  );
}
