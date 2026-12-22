import { Text, View } from "nsh";
import { Button } from "nsh/base";
import { toastMessage } from "../lib/toast";
import { SURFACE_PRESETS, surfaceShellClass } from "../ui/surface-tokens";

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
              position: "absolute",
              top: 14,
              alignSelf: "center",
              maxWidth: 420,
            }}
            class={`min-h-[38px] flex-row items-center gap-2 border-[0.5px] border-foreground/[0.1] px-3.5 py-2 ${surfaceShellClass("toast")}`}
          >
            <View class={`h-[6px] w-[6px] shrink-0 rounded-full ${dotClass(tone())}`} />
            <Text class="shrink text-[13px] font-medium text-foreground" style={{ numberOfLines: 2 }}>
              {text()}
            </Text>
          </Button>
        );
      }}
    </If>
  );
}
