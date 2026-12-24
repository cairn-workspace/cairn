import { colorScheme, createMotion, Easing, openUrl, reduceMotion, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { parseReleaseNotesLines } from "../lib/app-update";
import { showToast } from "../lib/toast";
import { appReleaseChannel, appReleasePageUrl, clearUpdatedNotice, updatedMeta, updatedTo } from "../store/app-store";
import { FloatingSurface } from "../ui/floating-primitives";
import { CheckSeal, Icon } from "../ui/icons";
import { MacButton } from "../ui/primitives";
import { FormSheet, SheetCard } from "../ui/settings-parts";

function UpdatedNoticePill(props: { version: string; onOpen: () => void; onClose: () => void }) {
  const motion = createMotion(
    reduceMotion()
      ? {}
      : {
          enter: {
            keyframes: { opacity: [0, 1], translateY: [6, 0] },
            duration: 220,
            easing: Easing.bezier(0.16, 1, 0.3, 1),
          },
        },
  );
  return (
    <View class="px-2 pt-3" style={motion.style}>
      <FloatingSurface preset="pill" testID="updated-notice" class="h-7 flex-row items-center gap-1 pl-1.5 pr-1">
        <CheckSeal size={14} color={colorScheme() === "dark" ? "#34d399" : "#006046"} />
        <Text class="min-w-0 flex-1 pl-0.5 text-[12px] font-medium text-emerald-800 dark:text-emerald-300" style={{ numberOfLines: 1 }}>
          {`已更新到 ${props.version}`}
        </Text>
        <MacButton testID="updated-notice-open" label="更新内容" class="h-[22px] rounded-full px-2.5 text-[12px]" onPress={props.onOpen} />
        <Button
          testID="updated-notice-close"
          accessibilityLabel="关闭"
          onPress={props.onClose}
          class="h-[22px] w-[22px] shrink-0 items-center justify-center rounded-full bg-foreground/[0.055] hover:opacity-70"
        >
          <Icon name="close" size={12} tone="fg" />
        </Button>
      </FloatingSurface>
    </View>
  );
}

export function UpdatedNotice() {
  const sheetOpen = signal(false);
  const channel = () => appReleaseChannel();
  const releaseUrl = () => appReleasePageUrl();
  const notesLines = () => parseReleaseNotesLines(updatedMeta()?.notes ?? null);

  const openChangelog = () => {
    sheetOpen.set(true);
  };

  const dismissAll = () => {
    sheetOpen.set(false);
    clearUpdatedNotice();
  };

  const openExternal = () => {
    void openUrl(releaseUrl()).catch(() => showToast("无法打开链接"));
  };

  return (
    <If when={updatedTo()}>
      {(version) => (
        <>
          <UpdatedNoticePill
            version={version()}
            onOpen={openChangelog}
            onClose={dismissAll}
          />
          <FormSheet
            testID="changelog-sheet"
            open={sheetOpen()}
            glass
            closeOnBackdropPress
            width={460}
            named
            icon={<CheckSeal size={20} color={colorScheme() === "dark" ? "#34d399" : "#006046"} />}
            title={`已更新到 ${version()}`}
            headerAccessory={
              <View class="rounded-full bg-foreground/[0.07] px-2 py-0.5">
                <Text class="text-[11px] font-medium text-muted-foreground">{channel()}</Text>
              </View>
            }
            onClose={dismissAll}
            actions={
              <View class="flex-1 flex-row items-center justify-between gap-2">
                <MacButton
                  testID="changelog-open-github"
                  label="在 GitHub 查看完整发布记录 ↗"
                  onPress={openExternal}
                />
                <MacButton
                  testID="changelog-dismiss-btn"
                  label="知道了"
                  variant="primary"
                  onPress={dismissAll}
                />
              </View>
            }
          >
            <SheetCard>
              <If
                when={notesLines().length > 0}
                else={
                  <View class="py-3">
                    <Text class="text-[13px] leading-5 text-muted-foreground">
                      本次更新未附带详细说明，可前往 GitHub Releases 查看完整提交记录。
                    </Text>
                  </View>
                }
              >
                <View class="gap-2 py-3">
                  <Each of={notesLines()} key={(line, idx) => `${idx}:${line}`}>
                    {(line) => (
                      <View class="flex-row items-start gap-2">
                        <Text class="mt-[1px] text-[13px] leading-5 text-muted-foreground">•</Text>
                        <Text class="min-w-0 flex-1 text-[13px] leading-5 text-foreground">{line()}</Text>
                      </View>
                    )}
                  </Each>
                </View>
              </If>
            </SheetCard>
          </FormSheet>
        </>
      )}
    </If>
  );
}
