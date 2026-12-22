import { Text, View } from "nsh";
import { Button } from "nsh/base";
import { toastMessage } from "../store/app-store";
import { Icon } from "../ui/icons";
import { SURFACE_PRESETS, surfaceShellClass } from "../ui/surface-tokens";

function toastTone(text: string): "error" | "ok" | "info" {
  if (/失败|出错|错误|拒绝|无法|未保存/.test(text)) return "error";
  if (/已|通过|完成|成功/.test(text)) return "ok";
  return "info";
}

export function ToastBanner() {
  return (
    <If when={toastMessage()}>
      {(text) => {
        const tone = () => toastTone(text());
        return (
          <View
            testID="toast-banner"
            style={{
              ...SURFACE_PRESETS.popover,
              borderRadius: 999,
              position: "absolute",
              top: 12,
              alignSelf: "center",
              maxWidth: 420,
            }}
            class={`flex-row items-center gap-2 border-[0.5px] border-foreground/[0.12] px-3.5 py-1.5 ${surfaceShellClass("popover")}`}
          >
            <Icon
              name={tone() === "error" ? "info" : tone() === "ok" ? "check" : "info"}
              size={14}
              tone={tone() === "error" ? "error" : tone() === "ok" ? "running" : "muted"}
            />
            <Text class="shrink text-[13px] text-foreground" style={{ numberOfLines: 2 }}>
              {text()}
            </Text>
            <Button
              accessibilityLabel="关闭提示"
              onPress={() => toastMessage.set("")}
              class="h-5 w-5 shrink-0 items-center justify-center rounded-full hover:bg-foreground/[0.08]"
            >
              <Icon name="close" size={10} tone="muted" strokeWidth={2.4} />
            </Button>
          </View>
        );
      }}
    </If>
  );
}
