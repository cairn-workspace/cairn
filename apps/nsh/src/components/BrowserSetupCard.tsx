import { openUrl, signal, Text, View } from "nsh";
import { OWN_BROWSER_EXTENSION_URL, type OwnBrowserSetup } from "../../../../packages/shared/src/protocol/own-browser";
import { browserSetupWords } from "../lib/own-browser-setup";
import { CARD_ROW } from "../ui/notice-card";
import { Icon } from "../ui/icons";
import { MacButton } from "../ui/primitives";

export function BrowserSetupCard(props: { setup: OwnBrowserSetup; onReply: (text: string) => Promise<unknown> }) {
  const busy = signal(false);
  const sentToStore = signal(false);
  const installFirst = () => props.setup.state === "not-connected" && !sentToStore();
  const words = () => browserSetupWords(props.setup);
  const code = () => (props.setup.state === "pairing" ? props.setup.code : null);
  const reply = (text: string) => {
    busy.set(true);
    void props.onReply(text).finally(() => busy.set(false));
  };
  return (
    <View testID="browser-setup" style={CARD_ROW.shape} class={`w-full max-w-[460px] gap-3 border-[0.5px] border-foreground/[0.06] p-3.5 ${CARD_ROW.fill}`}>
      <View class="flex-row items-start gap-2.5">
        <View class="h-[19px] justify-center">
          <Icon name="globe" size={16} tone="muted" />
        </View>
        <View class="min-w-0 flex-1 gap-0.5">
          <Text class="text-[14px] font-medium text-foreground">{words().title}</Text>
          <Text class="text-[13px] leading-[18px] text-muted-foreground">{words().body}</Text>
          <If when={code()}>
            {(value) => (
              <Text testID="browser-setup-code" class="pt-1.5 font-mono text-[20px] text-foreground" style={{ fontVariant: ["tabular-nums"] }}>
                {value()}
              </Text>
            )}
          </If>
        </View>
      </View>
      <View class="flex-row items-center justify-end gap-2">
        <MacButton testID="browser-setup-skip" label="跳过" disabled={busy()} onPress={() => reply("不用我的浏览器，换一种方式继续。")} />
        <If when={props.setup.state === "not-connected"}>
          <MacButton testID="browser-setup-install" variant={installFirst() ? "primary" : "default"} label="安装扩展" onPress={() => {
            sentToStore.set(true);
            void openUrl(OWN_BROWSER_EXTENSION_URL);
          }} />
        </If>
        <MacButton testID="browser-setup-continue" variant={installFirst() ? "default" : "primary"} label="继续" disabled={busy()} onPress={() => reply("继续")} />
      </View>
    </View>
  );
}
