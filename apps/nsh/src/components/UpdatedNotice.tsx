import { createMotion, Easing, openUrl, reduceMotion, signal, Text, token, View } from "nsh";
import { Button } from "nsh/base";
import { parseStructuredReleaseNotes, type ReleaseNoteKind } from "../lib/app-update";
import { showToast } from "../lib/toast";
import {
  appReleaseChannel,
  appReleasePageUrl,
  clearUpdatedNotice,
  traceLocale,
  updatedMeta,
  updatedTo,
} from "../store/app-store";
import { FloatingSurface } from "../ui/floating-primitives";
import { BrandMark, CheckSeal, Icon } from "../ui/icons";
import { NativeTooltip } from "../ui/native-tooltip";
import { CONTROL_FILL, MacButton } from "../ui/primitives";
import { FormSheet, SheetCard } from "../ui/settings-parts";

const BADGE_CLASS: Record<ReleaseNoteKind, { wrap: string; text: string }> = {
  highlights: { wrap: "bg-violet-500/12", text: "text-violet-700 dark:text-violet-300" },
  new: { wrap: "bg-emerald-500/12", text: "text-emerald-700 dark:text-emerald-300" },
  improved: { wrap: "bg-sky-500/12", text: "text-sky-700 dark:text-sky-300" },
  fixed: { wrap: "bg-amber-500/12", text: "text-amber-700 dark:text-amber-300" },
  other: { wrap: "bg-foreground/[0.06]", text: "text-muted-foreground" },
};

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
        <CheckSeal size={14} color={token("update-seal")} />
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
  const sections = () => parseStructuredReleaseNotes(updatedMeta()?.notes ?? null, traceLocale());
  const itemCount = () => sections().reduce((sum, section) => sum + section.items.length, 0);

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
            closeOnBackdropPress
            width={480}
            named
            settled
            confirm="知道了"
            onConfirm={dismissAll}
            onClose={dismissAll}
            listHeight={itemCount() > 7 ? 320 : undefined}
            icon={<CheckSeal size={20} color={token("update-seal")} />}
            title={`已更新到 ${version()}`}
            headerAccessory={
              <View class="rounded-full bg-foreground/[0.06] px-2 py-0.5">
                <Text class="text-[11px] font-medium text-muted-foreground">{channel()}</Text>
              </View>
            }
            footer={
              <NativeTooltip text="在 GitHub 查看完整发布记录" placement="top" testID="tooltip-changelog-github">
                <Button
                  testID="changelog-open-github"
                  accessibilityLabel="在 GitHub 查看完整发布记录"
                  onPress={openExternal}
                  class={`h-[30px] flex-row items-center gap-1 rounded-full px-2.5 ${CONTROL_FILL}`}
                >
                  <BrandMark vendor="github" size={14} />
                  <Icon name="external-link" size={12} tone="muted" />
                </Button>
              </NativeTooltip>
            }
          >
            <If
              when={sections().length > 0}
              else={
                <SheetCard>
                  <View class="py-3">
                    <Text class="text-[13px] leading-5 text-muted-foreground">
                      本次更新未附带详细说明，点击左下角 GitHub 图标查看完整提交记录。
                    </Text>
                  </View>
                </SheetCard>
              }
            >
              <View class="gap-3">
                <Each of={sections()} key={(section) => `${section.kind}:${section.label}`}>
                  {(section) => (
                    <SheetCard>
                      <View class="gap-2.5 py-3">
                        <View class="flex-row items-center">
                          <View class={`rounded-full px-2 py-0.5 ${BADGE_CLASS[section().kind].wrap}`}>
                            <Text class={`text-[11px] font-semibold ${BADGE_CLASS[section().kind].text}`}>
                              {section().label}
                            </Text>
                          </View>
                        </View>
                        <View class="gap-2">
                          <Each of={section().items} key={(item, idx) => `${idx}:${item.text}`}>
                            {(item) => (
                              <View class="flex-row items-start gap-2">
                                <Text class="mt-[1px] text-[13px] leading-5 text-muted-foreground">•</Text>
                                <Text class="min-w-0 flex-1 text-[13px] leading-5 text-foreground">{item().text}</Text>
                                <If when={item().pr}>
                                  {(pr) => (
                                    <Text class="shrink-0 pt-[2px] font-mono text-[11px] text-muted-foreground">
                                      {pr()}
                                    </Text>
                                  )}
                                </If>
                              </View>
                            )}
                          </Each>
                        </View>
                      </View>
                    </SheetCard>
                  )}
                </Each>
              </View>
            </If>
          </FormSheet>
        </>
      )}
    </If>
  );
}
