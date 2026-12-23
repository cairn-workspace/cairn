import { openUrl, Text, View } from "nsh";
import { Button } from "nsh/base";
import { showToast } from "../lib/toast";
import { updatedTo } from "../store/app-store";
import { FloatingSurface } from "../ui/floating-primitives";
import { Icon } from "../ui/icons";
import { MacButton } from "../ui/primitives";

const RELEASE_PAGE = "https://github.com/cairn-workspace/cairn/releases/tag/nsh-preview";

export function UpdatedNotice() {
  const openRelease = () => {
    updatedTo.set(null);
    void openUrl(RELEASE_PAGE).catch(() => showToast("无法打开链接"));
  };
  return (
    <If when={updatedTo()}>
      {(version) => (
        <View class="px-2 pt-3">
          <FloatingSurface preset="pill" testID="updated-notice" class="h-7 flex-row items-center gap-1 pl-1.5 pr-1">
            <View class="h-3.5 w-3.5 shrink-0 items-center justify-center rounded-full bg-emerald-800 dark:bg-emerald-600">
              <Icon name="check" size={12} color="#ffffff" />
            </View>
            <Text class="min-w-0 flex-1 pl-0.5 text-[12px] font-medium text-emerald-800 dark:text-emerald-300" style={{ numberOfLines: 1 }}>
              {`已更新到 ${version()}`}
            </Text>
            <MacButton testID="updated-notice-open" label="更新内容" class="h-[22px] rounded-full px-2.5 text-[12px]" onPress={openRelease} />
            <Button
              testID="updated-notice-close"
              accessibilityLabel="关闭"
              onPress={() => updatedTo.set(null)}
              class="h-[22px] w-[22px] shrink-0 items-center justify-center rounded-full bg-foreground/[0.055] hover:opacity-70"
            >
              <Icon name="close" size={12} tone="fg" />
            </Button>
          </FloatingSurface>
        </View>
      )}
    </If>
  );
}
