import { Text } from "nsh";
import { toastMessage } from "../lib/toast";
import { LuminousPill, type LuminousPillTone } from "../ui/luminous-pill";

function toastTone(text: string): LuminousPillTone {
  if (/失败|出错|错误|拒绝|无法|未保存/.test(text)) return "error";
  if (/已|通过|完成|成功|Copied|copied/.test(text)) return "ok";
  return "info";
}

export function ToastBanner() {
  return (
    <If when={toastMessage()}>
      {(text) => (
        <LuminousPill
          testID="toast-banner"
          tone={toastTone(text())}
          accessibilityLabel={text()}
          onPress={() => toastMessage.set(null)}
          style={{ position: "absolute", top: 14, alignSelf: "center", maxWidth: 420 }}
        >
          <Text class="shrink text-[14.5px] font-normal text-foreground" style={{ numberOfLines: 1 }}>
            {text()}
          </Text>
        </LuminousPill>
      )}
    </If>
  );
}
