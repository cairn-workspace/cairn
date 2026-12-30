import { signal, Text, View } from "nsh";
import { Button, TitleBar } from "nsh/base";
import { t } from "../../i18n";
import {
  connectAndBootstrap,
  connectionError,
  hostConfig,
  pairingBusy,
  signInTo,
  useThisComputer,
} from "../../store/app-store";
import { loadLocalHostConfig } from "../../api/http";
import { canUseThisComputer } from "../../api/this-computer";
import { barTop, isPhone } from "../../lib/phone";
import { CairnMark } from "../../ui/icons";
import { NativeTooltip } from "../../ui/native-tooltip";
import { MacButton } from "../../ui/primitives";
import { TYPE } from "../../ui/typography-tokens";
import { SignInForm } from "./SignInForm";
import { WelcomeScene } from "./WelcomeScene";

const FORM_HEIGHT = 480;
const BIG_BUTTON = "h-[34px] rounded-[13px]";
const START_BUTTON = "h-[44px] rounded-[16px]";

function TextButton(props: { testID: string; label: string; onPress: () => void }) {
  return (
    <Button testID={props.testID} disabled={pairingBusy()} onPress={props.onPress} class="h-[26px] items-center justify-center rounded-[7px] px-2 hover:bg-foreground/[0.055]">
      <Text class="text-[13px] text-muted-foreground">{props.label}</Text>
    </Button>
  );
}

function Welcome(props: { onServer: () => void; connected?: boolean; onContinue?: () => void }) {
  return (
    <View testID="welcome" class="max-h-full w-full max-w-[560px] items-center">
      <WelcomeScene />
      <Text class={`pt-9 ${TYPE.heroDisplay} text-foreground`}>{t("pairing.welcome")}</Text>
      <Text class="pt-2 text-center text-[16px] leading-[24px] text-muted-foreground">
        {t("pairing.subtitle")}
      </Text>
      <View class="w-[280px] gap-3 pt-7">
        <NativeTooltip text={t("pairing.startAbout")} placement="right">
          <MacButton
            testID="pairing-this-computer-btn"
            variant="primary"
            class={START_BUTTON}
            labelClass="text-[16px] font-medium"
            label={t("pairing.startLocal")}
            accessibilityLabel={t("pairing.startLocalLabel")}
            busy={pairingBusy()}
            onPress={() => {
              if (props.connected && props.onContinue) {
                props.onContinue();
                return;
              }
              void useThisComputer();
            }}
          />
        </NativeTooltip>
        <NativeTooltip text={t("pairing.serverAbout")} placement="bottom" class="self-center">
          <TextButton testID="pairing-use-server-btn" label={t("pairing.useServer")} onPress={props.onServer} />
        </NativeTooltip>
      </View>
      <View class="min-h-[40px] pt-2">
        <If when={Boolean(connectionError())}>
          <Text testID="pairing-connection-error" class="text-center text-[12px] leading-[16px] text-status-error">{connectionError()}</Text>
        </If>
      </View>
    </View>
  );
}

export function PairingContent(props: {
  connected?: boolean;
  onContinue?: () => void;
  onServerPageChange?: (onServer: boolean) => void;
}) {
  const lastServer = hostConfig()?.source === "this-computer" ? "" : (hostConfig()?.url ?? "");
  const initialServerPage = !props.connected && (lastServer !== "" || !canUseThisComputer());
  const onServerPage = signal(initialServerPage);
  const savedLogin = signal(false);
  void loadLocalHostConfig().then((found) => savedLogin.set(found !== null));
  const show = (serverPage: boolean) => {
    connectionError.set(null);
    onServerPage.set(serverPage);
    props.onServerPageChange?.(serverPage);
  };
  props.onServerPageChange?.(initialServerPage);

  return (
    <View class={`flex-1 w-full items-center px-6 ${isPhone ? "" : "justify-center pb-12"}`} style={{ paddingTop: props.connected ? 0 : barTop() }}>
      <If when={!onServerPage()}>
        <Welcome onServer={() => show(true)} connected={props.connected} onContinue={props.onContinue} />
      </If>
      <If when={onServerPage()}>
        <View class="w-full max-w-[340px]" style={{ height: FORM_HEIGHT }}>
          <View class="items-center gap-3 pb-3">
            <CairnMark size={36} tone="fg" />
            <Text class={`${TYPE.pageTitle} text-foreground`}>{t("pairing.connectServer")}</Text>
          </View>
          <SignInForm url={lastServer} label={t("pairing.connect")} buttonClass={BIG_BUTTON} onSubmit={signInTo} />
          <View class="gap-2 pt-2">
            <If when={savedLogin()}>
              <MacButton
                testID="pairing-saved-btn"
                class={BIG_BUTTON}
                label={t("pairing.useSavedLogin")}
                onPress={() => void connectAndBootstrap()}
              />
            </If>
            <If when={canUseThisComputer() || Boolean(props.connected)}>
              <TextButton testID="pairing-back-btn" label={t("pairing.back")} onPress={() => show(false)} />
            </If>
          </View>
        </View>
      </If>
    </View>
  );
}

export function PairingView() {
  const onServer = signal(false);
  return (
    <View testID="pairing-view" class={`flex-1 ${onServer() ? "bg-background" : "bg-onboard-bg"}`}>
      <If when={!isPhone}>
        <TitleBar class="h-[48px] w-full" />
      </If>
      <PairingContent onServerPageChange={(v) => onServer.set(v)} />
    </View>
  );
}
