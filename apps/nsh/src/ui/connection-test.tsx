import { effect, signal, Text, untracked, View } from "nsh";
import { FloatingSurface } from "./floating-primitives";
import { Icon } from "./icons";
import { hasNativeControls, NativeArrowPopover } from "./native-controls";
import { MacButton } from "./primitives";

export interface ConnectionResult {
  ok: boolean;
  title: string;
  detail: string;
}

export function ConnectionTest(props: {
  testID: string;
  label?: string;
  subject: string;
  disabled?: boolean;
  run: () => Promise<ConnectionResult>;
}) {
  const busy = signal(false);
  const result = signal<(ConnectionResult & { nonce: number }) | null>(null);
  let attempt = 0;
  effect(() => {
    void props.subject;
    untracked(() => {
      attempt += 1;
      busy.set(false);
      result.set(null);
    });
  });
  const start = async () => {
    const mine = ++attempt;
    result.set(null);
    busy.set(true);
    const found = await props.run().catch((err: unknown) => ({ ok: false, title: "没有测成", detail: err instanceof Error ? err.message : String(err) }));
    if (mine !== attempt) return;
    busy.set(false);
    result.set({ ...found, nonce: mine });
  };
  return (
    <View class="relative shrink-0">
      <MacButton testID={props.testID} label={props.label ?? "测试连接"} busy={busy()} disabled={props.disabled} onPress={() => void start()} />
      <If when={hasNativeControls}>
        <NativeArrowPopover testID={`${props.testID}-result`} result={result()} style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0, pointerEvents: "none" }} />
      </If>
      <If when={hasNativeControls ? null : result()}>
        {(found) => (
          <FloatingSurface preset="popover" testID={`${props.testID}-result`} width={292} style={{ position: "absolute", top: 34, right: 0, zIndex: 60 }} class="flex-row items-start gap-2.5 px-3.5 py-2.5">
            <Icon name={found().ok ? "check-circle" : "alert-circle"} size={16} tone={found().ok ? "running" : "waiting"} />
            <View role="status" accessibilityLabel={`${found().title}，${found().detail}`} class="min-w-0 flex-1 gap-0.5">
              <Text class="text-[13px] font-semibold text-foreground">{found().title}</Text>
              <Text class="text-[12px] leading-[17px] text-muted-foreground" style={{ numberOfLines: 10 }}>{found().detail}</Text>
            </View>
          </FloatingSurface>
        )}
      </If>
    </View>
  );
}
