import { signal, Text, View } from "nsh";
import { Button, Input, TitleBar } from "nsh/base";
import {
  connectAndBootstrap,
  connectionError,
  connectionState,
  pairAndConnect,
  pairingBusy,
} from "../store/app-store";
import { CairnMark, Icon } from "../ui/icons";
import { MacButton, SectionCard } from "../ui/primitives";

export function PairingView() {
  const mode = signal<"code" | "token">("code");
  const serverUrl = signal("");
  const pairCode = signal("");
  const deviceName = signal("Cairn macOS");
  const manualToken = signal("");

  const submitPair = async () => {
    if (!serverUrl().trim() || !pairCode().trim() || pairingBusy()) return;
    await pairAndConnect(serverUrl(), pairCode(), deviceName().trim() || "Cairn macOS");
  };

  const submitToken = async () => {
    if (!serverUrl().trim() || !manualToken().trim()) return;
    await connectAndBootstrap({ url: serverUrl(), token: manualToken() });
    manualToken.set("");
  };

  return (
    <View testID="pairing-view" class="flex-1 bg-background">
      <TitleBar class="h-[48px] w-full" />
      <View class="flex-1 items-center justify-center px-6 pb-10">
        <View class="w-full max-w-[420px] gap-5">
          <View class="items-center gap-2.5">
            <View class="h-12 w-12 rounded-2xl border border-glass-border bg-card/85 items-center justify-center">
              <CairnMark size={26} tone="fg" />
            </View>
            <Text class="text-[20px] font-semibold text-foreground">连接 Cairn 服务端</Text>
            <Text class="text-[13.5px] text-muted-foreground text-center">
              使用配对码绑定此 Mac，或填写已有的设备令牌连接。
            </Text>
          </View>

          <View class="flex-row rounded-xl bg-muted/60 p-1 gap-1">
            <Button
              testID="pairing-mode-code"
              onPress={() => mode.set("code")}
              class={`flex-1 h-8 rounded-lg items-center justify-center transition-colors ${
                mode() === "code" ? "bg-card" : "hover:bg-card/50"
              }`}
            >
              <Text
                class={`text-[13.5px] ${
                  mode() === "code" ? "font-semibold text-foreground" : "text-muted-foreground"
                }`}
              >
                配对码连接
              </Text>
            </Button>
            <Button
              testID="pairing-mode-token"
              onPress={() => mode.set("token")}
              class={`flex-1 h-8 rounded-lg items-center justify-center transition-colors ${
                mode() === "token" ? "bg-card" : "hover:bg-card/50"
              }`}
            >
              <Text
                class={`text-[13.5px] ${
                  mode() === "token" ? "font-semibold text-foreground" : "text-muted-foreground"
                }`}
              >
                手动令牌
              </Text>
            </Button>
          </View>

          <SectionCard>
            <View class="gap-1.5">
              <Text class="text-[12.5px] font-medium text-muted-foreground">服务器地址</Text>
              <Input
                testID="pairing-url-input"
                value={serverUrl()}
                onChange={(e) => serverUrl.set(e.value)}
                placeholder="https://cairn.example.com"
                class="h-9 rounded-lg border border-hairline bg-background px-3 text-[14px] text-foreground"
              />
            </View>

            <If when={mode() === "code"}>
              <View class="gap-1.5">
                <Text class="text-[12.5px] font-medium text-muted-foreground">配对码</Text>
                <Input
                  testID="pairing-code-input"
                  value={pairCode()}
                  onChange={(e) => pairCode.set(e.value)}
                  placeholder="输入 Cairn 网页端生成的配对码"
                  submitBehavior="submit"
                  onSubmit={() => void submitPair()}
                  class="h-9 rounded-lg border border-hairline bg-background px-3 text-[14px] text-foreground"
                />
              </View>
              <View class="gap-1.5">
                <Text class="text-[12.5px] font-medium text-muted-foreground">设备名称</Text>
                <Input
                  value={deviceName()}
                  onChange={(e) => deviceName.set(e.value)}
                  placeholder="Cairn macOS"
                  class="h-9 rounded-lg border border-hairline bg-background px-3 text-[14px] text-foreground"
                />
              </View>
            </If>

            <If when={mode() === "token"}>
              <View class="gap-1.5">
                <Text class="text-[12.5px] font-medium text-muted-foreground">设备令牌</Text>
                <Input
                  testID="pairing-token-input"
                  value={manualToken()}
                  onChange={(e) => manualToken.set(e.value)}
                  masked
                  placeholder="粘贴 Device Token（不落日志）"
                  submitBehavior="submit"
                  onSubmit={() => void submitToken()}
                  class="h-9 rounded-lg border border-hairline bg-background px-3 text-[14px] text-foreground"
                />
              </View>
            </If>

            <If when={Boolean(connectionError())}>
              <View class="flex-row items-start gap-2 rounded-lg bg-status-error-soft px-3 py-2">
                <Icon name="close" size={15} tone="error" />
                <Text class="flex-1 text-[13px] text-status-error">{connectionError()}</Text>
              </View>
            </If>

            <View class="pt-1 flex-row items-center justify-between gap-2">
              <MacButton
                size="sm"
                variant="subtle"
                label="重试本机配置"
                onPress={() => void connectAndBootstrap()}
              />
              <If when={mode() === "code"}>
                <MacButton
                  testID="pairing-submit-btn"
                  variant="primary"
                  label={pairingBusy() ? "配对中…" : "配对并连接"}
                  disabled={pairingBusy() || !serverUrl().trim() || !pairCode().trim()}
                  onPress={() => void submitPair()}
                />
              </If>
              <If when={mode() === "token"}>
                <MacButton
                  testID="pairing-token-submit-btn"
                  variant="primary"
                  label={connectionState() === "loading" ? "连接中…" : "连接"}
                  disabled={connectionState() === "loading" || !serverUrl().trim() || !manualToken().trim()}
                  onPress={() => void submitToken()}
                />
              </If>
            </View>
          </SectionCard>
        </View>
      </View>
    </View>
  );
}
