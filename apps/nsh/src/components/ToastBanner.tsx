import { Text, View } from "nsh";
import { Button } from "nsh/base";
import { toastMessage } from "../lib/toast";
import { SURFACE_PRESETS, surfaceShellClass, TOAST_GLOW_BG } from "../ui/surface-tokens";

type ToastTone = "error" | "ok" | "info";

function toastTone(text: string): ToastTone {
  if (/失败|出错|错误|拒绝|无法|未保存/.test(text)) return "error";
  if (/已|通过|完成|成功|Copied|copied/.test(text)) return "ok";
  return "info";
}

function dotClass(tone: ToastTone): string {
  switch (tone) {
    case "ok":
      return "bg-status-running";
    case "error":
      return "bg-status-error";
    case "info":
      return "bg-foreground/55";
  }
}

function ringClass(tone: ToastTone): string {
  switch (tone) {
    case "ok":
      return "bg-status-running/15";
    case "error":
      return "bg-status-error/15";
    case "info":
      return "bg-foreground/[0.07]";
  }
}

export function ToastBanner() {
  return (
    <If when={toastMessage()}>
      {(text) => {
        const tone = () => toastTone(text());
        return (
          <Button
            testID="toast-banner"
            accessibilityLabel={text()}
            onPress={() => toastMessage.set(null)}
            style={{
              ...SURFACE_PRESETS.toast,
              backgroundImage: TOAST_GLOW_BG[tone()],
              position: "absolute",
              top: 14,
              alignSelf: "center",
              maxWidth: 420,
            }}
            class={`min-h-[42px] flex-row items-center gap-2.5 border-[0.5px] border-foreground/[0.09] px-4 py-2.5 ${surfaceShellClass("toast")}`}
          >
            <View class={`h-[18px] w-[18px] shrink-0 items-center justify-center rounded-full ${ringClass(tone())}`}>
              <View class={`h-[6px] w-[6px] rounded-full ${dotClass(tone())}`} />
            </View>
            <Text class="shrink text-[13.5px] font-medium text-foreground" style={{ numberOfLines: 2 }}>
              {text()}
            </Text>
          </Button>
        );
      }}
    </If>
  );
}
