import { signal, Text, View } from "nsh";
import { Button, TitleBar } from "nsh/base";
import {
  connectAndBootstrap,
  connectionError,
  hostConfig,
  pairingBusy,
  signInTo,
  useThisComputer,
} from "../store/app-store";
import { loadLocalHostConfig } from "../api/http";
import { canUseThisComputer } from "../api/this-computer";
import { CairnMark } from "../ui/icons";
import { MacButton } from "../ui/primitives";
import { SignInForm } from "./SignInForm";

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

function Welcome(props: { onServer: () => void }) {
  return (
    <View testID="welcome" class="w-full max-w-[480px] items-center">
      <CairnMark size={84} tone="fg" />
      <Text class="pt-7 text-[42px] font-medium tracking-tight leading-[50px] text-foreground">欢迎使用 Cairn</Text>
      <Text class="pt-3 text-center text-[17px] leading-[26px] text-muted-foreground">
        {"对话、任务和文件保存在本机，\n之后可随时迁移到服务器。"}
      </Text>
      <View class="w-[280px] gap-3 pt-10">
        <MacButton
          testID="pairing-this-computer-btn"
          variant="primary"
          class={START_BUTTON}
          labelClass="text-[16px] font-medium"
          label="开始使用"
          accessibilityLabel="在本机开始使用"
          busy={pairingBusy()}
          onPress={() => void useThisComputer()}
        />
        <TextButton testID="pairing-use-server-btn" label="连接到已有的服务器" onPress={props.onServer} />
      </View>
      <View class="min-h-[40px] pt-2">
        <If when={Boolean(connectionError())}>
          <Text testID="pairing-connection-error" class="text-center text-[12.5px] leading-[16px] text-status-error">{connectionError()}</Text>
        </If>
      </View>
    </View>
  );
}

export function PairingView() {
  const lastServer = hostConfig()?.source === "this-computer" ? "" : (hostConfig()?.url ?? "");
  const onServerPage = signal(lastServer !== "" || !canUseThisComputer());
  const savedLogin = signal(false);
  void loadLocalHostConfig().then((found) => savedLogin.set(found !== null));
  const show = (serverPage: boolean) => {
    connectionError.set(null);
    onServerPage.set(serverPage);
  };

  return (
    <View testID="pairing-view" class="flex-1 bg-background">
      <TitleBar class="h-[48px] w-full" />
      <View class="flex-1 items-center justify-center px-6 pb-12">
        <If when={!onServerPage()}>
          <Welcome onServer={() => show(true)} />
        </If>
        <If when={onServerPage()}>
          <View class="w-full max-w-[340px]" style={{ height: FORM_HEIGHT }}>
            <View class="items-center gap-3 pb-3">
              <CairnMark size={36} tone="fg" />
              <Text class="text-[28px] font-medium tracking-tight leading-[35px] text-foreground">连接服务器</Text>
            </View>
            <SignInForm url={lastServer} label="连接" buttonClass={BIG_BUTTON} onSubmit={signInTo} />
            <View class="gap-2 pt-2">
              <If when={savedLogin()}>
                <MacButton
                  testID="pairing-saved-btn"
                  class={BIG_BUTTON}
                  label="使用本机已保存的登录"
                  onPress={() => void connectAndBootstrap()}
                />
              </If>
              <If when={canUseThisComputer()}>
                <TextButton testID="pairing-back-btn" label="返回" onPress={() => show(false)} />
              </If>
            </View>
          </View>
        </If>
      </View>
    </View>
  );
}
