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

function dotHex(tone: ToastTone): string {
  switch (tone) {
    case "ok":
      return "#036a4f";
    case "error":
      return "#b91c1c";
    case "info":
      return "#52525b";
  }
}

function haloHex(tone: ToastTone): string {
  switch (tone) {
    case "ok":
      return "#036a4f2e";
    case "error":
      return "#b91c1c26";
    case "info":
      return "#52525b1c";
  }
}

function borderClass(tone: ToastTone): string {
  switch (tone) {
    case "ok":
      return "border-[0.5px] border-[#d3dcd8]";
    case "error":
      return "border-[0.5px] border-[#e2d1d1]";
    case "info":
      return "border-[0.5px] border-[#dbdddf]";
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
              height: 45,
            }}
            class={`flex-row items-center gap-[15px] pl-[18px] pr-[22px] ${borderClass(tone())} ${surfaceShellClass("toast")}`}
          >
            <View
              style={{
                position: "absolute",
                left: 6,
                top: 8,
                width: 28,
                height: 28,
                borderRadius: 14,
                backgroundColor: haloHex(tone()),
                filter: "blur(9px)",
                pointerEvents: "none",
              }}
            />
            <View
              style={{ width: 5, height: 5, borderRadius: 999, backgroundColor: dotHex(tone()) }}
              class="shrink-0"
            />
            <Text class="shrink text-[14.5px] font-normal text-foreground" style={{ numberOfLines: 1 }}>
              {text()}
            </Text>
          </Button>
        );
      }}
    </If>
  );
}
