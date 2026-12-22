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

function topWash(tone: ToastTone): string {
  switch (tone) {
    case "ok":
      return "linear-gradient(to bottom, rgba(12, 138, 86, 0.18) 0%, transparent 62%)";
    case "error":
      return "linear-gradient(to bottom, rgba(220, 48, 48, 0.18) 0%, transparent 62%)";
    case "info":
      return "linear-gradient(to bottom, rgba(0, 113, 227, 0.14) 0%, transparent 62%)";
  }
}

function dotGlow(tone: ToastTone): string {
  switch (tone) {
    case "ok":
      return "radial-gradient(circle, rgba(12, 138, 86, 0.34) 0%, transparent 72%)";
    case "error":
      return "radial-gradient(circle, rgba(220, 48, 48, 0.34) 0%, transparent 72%)";
    case "info":
      return "radial-gradient(circle, rgba(0, 113, 227, 0.28) 0%, transparent 72%)";
  }
}

function dotClass(tone: ToastTone): string {
  switch (tone) {
    case "ok":
      return "bg-status-running";
    case "error":
      return "bg-status-error";
    case "info":
      return "bg-primary";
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
            class={`min-h-[40px] flex-row items-center gap-2.5 border-[0.5px] border-foreground/[0.11] px-4 py-2 ${surfaceShellClass("toast")}`}
          >
            <View
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                right: 0,
                bottom: 0,
                backgroundImage: topWash(tone()),
                pointerEvents: "none",
              }}
            />
            <View
              style={{
                position: "absolute",
                left: -14,
                top: -16,
                width: 72,
                height: 72,
                borderRadius: 36,
                backgroundImage: dotGlow(tone()),
                pointerEvents: "none",
              }}
            />
            <View class={`h-[7px] w-[7px] shrink-0 rounded-full ${dotClass(tone())}`} />
            <Text class="shrink text-[13.5px] font-medium text-foreground" style={{ numberOfLines: 2 }}>
              {text()}
            </Text>
          </Button>
        );
      }}
    </If>
  );
}
