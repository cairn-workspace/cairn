import { signal, Text, View } from "nsh";
import { Button, Input, TitleBar } from "nsh/base";
import {
  connectAndBootstrap,
  connectionError,
  connectionState,
  pairAndConnect,
  pairingBusy,
  signInAndConnect,
} from "../store/app-store";
import { CairnMark, Icon } from "../ui/icons";
import { MacButton, SectionCard } from "../ui/primitives";

type AuthMode = "password" | "code" | "token";

const MODES: readonly { id: AuthMode; testID: string; label: string }[] = [
  { id: "password", testID: "pairing-mode-password", label: "Password" },
  { id: "code", testID: "pairing-mode-code", label: "Pairing Code" },
  { id: "token", testID: "pairing-mode-token", label: "Device Token" },
];

const INPUT_CLS = "h-9 rounded-lg border border-hairline bg-background px-3 text-[14px] text-foreground";

export function PairingView() {
  const mode = signal<AuthMode>("password");
  const serverUrl = signal("");
  const ownerPassword = signal("");
  const pairCode = signal("");
  const deviceName = signal("Cairn macOS");
  const manualToken = signal("");

  const submitPassword = async () => {
    if (!serverUrl().trim() || !ownerPassword() || pairingBusy()) return;
    const secret = ownerPassword();
    ownerPassword.set("");
    await signInAndConnect(serverUrl(), secret, deviceName().trim() || "Cairn macOS");
  };

  const submitPair = async () => {
    if (!serverUrl().trim() || !pairCode().trim() || pairingBusy()) return;
    await pairAndConnect(serverUrl(), pairCode(), deviceName().trim() || "Cairn macOS");
  };

  const submitToken = async () => {
    if (!serverUrl().trim() || !manualToken().trim()) return;
    const secret = manualToken();
    manualToken.set("");
    await connectAndBootstrap({ url: serverUrl(), token: secret });
  };

  return (
    <View testID="pairing-view" class="flex-1 bg-background">
      <TitleBar class="h-[48px] w-full" />
      <View class="flex-1 items-center justify-center px-6 pb-10">
        <View class="w-full max-w-[440px] gap-5">
          <View class="items-center gap-2.5">
            <View class="h-12 w-12 rounded-2xl border border-glass-border bg-card/85 items-center justify-center">
              <CairnMark size={26} tone="fg" />
            </View>
            <Text class="text-[20px] font-semibold text-foreground">Sign in to Cairn</Text>
            <Text class="text-[13.5px] text-muted-foreground text-center">
              Sign in with your server password, a one-time CLI pairing code (cairn pair), or a device token.
            </Text>
          </View>

          <View class="flex-row rounded-xl bg-muted/60 p-1 gap-1">
            <Each of={MODES} key={(item) => item.id}>
              {(item) => (
                <Button
                  testID={item().testID}
                  onPress={() => mode.set(item().id)}
                  class={`flex-1 h-8 rounded-lg items-center justify-center transition-colors ${
                    mode() === item().id ? "bg-card" : "hover:bg-card/50"
                  }`}
                >
                  <Text
                    class={`text-[13px] ${
                      mode() === item().id ? "font-semibold text-foreground" : "text-muted-foreground"
                    }`}
                  >
                    {item().label}
                  </Text>
                </Button>
              )}
            </Each>
          </View>

          <SectionCard>
            <View class="gap-1.5">
              <Text class="text-[12.5px] font-medium text-muted-foreground">Server URL</Text>
              <Input
                testID="pairing-url-input"
                value={serverUrl()}
                onChange={(e) => serverUrl.set(e.value)}
                placeholder="https://cairn.example.com"
                class={INPUT_CLS}
              />
            </View>

            <If when={mode() === "password"}>
              <View class="gap-1.5">
                <Text class="text-[12.5px] font-medium text-muted-foreground">Owner Password</Text>
                <Input
                  testID="pairing-password-input"
                  value={ownerPassword()}
                  onChange={(e) => ownerPassword.set(e.value)}
                  masked
                  placeholder="Enter server owner password"
                  submitBehavior="submit"
                  onSubmit={() => void submitPassword()}
                  class={INPUT_CLS}
                />
              </View>
              <View class="gap-1.5">
                <Text class="text-[12.5px] font-medium text-muted-foreground">Device Name</Text>
                <Input
                  testID="pairing-device-input"
                  value={deviceName()}
                  onChange={(e) => deviceName.set(e.value)}
                  placeholder="Cairn macOS"
                  class={INPUT_CLS}
                />
              </View>
            </If>

            <If when={mode() === "code"}>
              <View class="gap-1.5">
                <Text class="text-[12.5px] font-medium text-muted-foreground">One-Time Pairing Code</Text>
                <Input
                  testID="pairing-code-input"
                  value={pairCode()}
                  onChange={(e) => pairCode.set(e.value)}
                  placeholder="Run cairn pair on the server to get a code"
                  submitBehavior="submit"
                  onSubmit={() => void submitPair()}
                  class={INPUT_CLS}
                />
              </View>
              <View class="gap-1.5">
                <Text class="text-[12.5px] font-medium text-muted-foreground">Device Name</Text>
                <Input
                  value={deviceName()}
                  onChange={(e) => deviceName.set(e.value)}
                  placeholder="Cairn macOS"
                  class={INPUT_CLS}
                />
              </View>
            </If>

            <If when={mode() === "token"}>
              <View class="gap-1.5">
                <Text class="text-[12.5px] font-medium text-muted-foreground">Device Token</Text>
                <Input
                  testID="pairing-token-input"
                  value={manualToken()}
                  onChange={(e) => manualToken.set(e.value)}
                  masked
                  placeholder="Paste device token"
                  submitBehavior="submit"
                  onSubmit={() => void submitToken()}
                  class={INPUT_CLS}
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
              <MacButton label="Retry local config" onPress={() => void connectAndBootstrap()} />
              <If when={mode() === "password"}>
                <MacButton
                  testID="pairing-password-submit-btn"
                  variant="primary"
                  label={pairingBusy() ? "Signing in..." : "Sign in"}
                  disabled={pairingBusy() || !serverUrl().trim() || !ownerPassword()}
                  onPress={() => void submitPassword()}
                />
              </If>
              <If when={mode() === "code"}>
                <MacButton
                  testID="pairing-submit-btn"
                  variant="primary"
                  label={pairingBusy() ? "Pairing..." : "Pair & Connect"}
                  disabled={pairingBusy() || !serverUrl().trim() || !pairCode().trim()}
                  onPress={() => void submitPair()}
                />
              </If>
              <If when={mode() === "token"}>
                <MacButton
                  testID="pairing-token-submit-btn"
                  variant="primary"
                  label={connectionState() === "loading" ? "Connecting..." : "Connect"}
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
