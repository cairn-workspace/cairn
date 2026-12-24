import { createMotion, Easing, openUrl, reduceMotion, signal, Text, token, View } from "nsh";
import { Button, TextView } from "nsh/base";
import {
  formatReleaseNoteItemMarkdown,
  parseReleaseMeta,
  parseStructuredReleaseNotes,
  type ReleaseNoteKind,
} from "../lib/app-update";
import { showToast } from "../lib/toast";
import {
  appReleaseChannel,
  appReleasePageUrl,
  clearUpdatedNotice,
  traceLocale,
  updatedMeta,
  updatedTo,
} from "../store/app-store";
import { AppScroll } from "../ui/app-scroll";
import { AppSheet } from "../ui/app-sheet";
import { FloatingSurface } from "../ui/floating-primitives";
import { BrandMark, CheckSeal, Icon } from "../ui/icons";
import { NativeTooltip } from "../ui/native-tooltip";
import { CONTROL_FILL, MacButton } from "../ui/primitives";
import { SheetFooter } from "../ui/settings-parts";

const SECTION_ICON: Record<ReleaseNoteKind, string> = {
  highlights: "sparkles",
  new: "plus",
  improved: "zap",
  fixed: "wrench",
  other: "layers",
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
  const rawNotes = () => updatedMeta()?.notes ?? null;
  const meta = () => parseReleaseMeta(rawNotes());
  const sections = () => parseStructuredReleaseNotes(rawNotes(), traceLocale());
  const subtitle = () => (meta().date ? `${channel()} · ${meta().date}` : channel());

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
          <AppSheet
            testID="changelog-sheet"
            open={sheetOpen()}
            label={meta().headline ?? `已更新到 ${version()}`}
            width={540}
            onClose={dismissAll}
          >
            <View class="gap-4">
              <View class="gap-1.5">
                <Text class="text-[18px] font-semibold leading-[24px] text-foreground">
                  {meta().headline ?? `已更新到 ${version()}`}
                </Text>
                <View class="flex-row items-center gap-2">
                  <View class="rounded-full bg-foreground/[0.06] px-2 py-0.5">
                    <Text class="font-mono text-[11.5px] font-medium text-muted-foreground">{version()}</Text>
                  </View>
                  <Text class="text-[12px] text-muted-foreground">{subtitle()}</Text>
                </View>
              </View>

              <If
                when={sections().length > 0}
                else={
                  <View class="py-4">
                    <Text class="text-[13px] leading-[20px] text-muted-foreground">
                      本次更新未附带详细说明，点击左下角 GitHub 图标查看完整提交记录。
                    </Text>
                  </View>
                }
              >
                <AppScroll testID="changelog-scroll" style={{ maxHeight: 420 }} class="pr-1">
                  <View class="gap-5 pb-2 pt-1">
                    <Each of={sections()} key={(section) => `${section.kind}:${section.label}`}>
                      {(section) => (
                        <View class="gap-2">
                          <View class="flex-row items-center gap-1.5">
                            <Icon name={SECTION_ICON[section().kind]} size={16} tone="muted" />
                            <Text class="text-[14px] font-semibold text-foreground">{section().label}</Text>
                          </View>
                          <View class="gap-2 pl-0.5">
                            <Each of={section().items} key={(item, idx) => `${idx}:${item.text}`}>
                              {(item) => (
                                <View class="flex-row items-start gap-2">
                                  <Text class="mt-[1px] text-[13px] leading-[20px] text-foreground/70">•</Text>
                                  <TextView
                                    selectable
                                    markdown={formatReleaseNoteItemMarkdown(item())}
                                    class="min-w-0 flex-1 text-[13px] leading-[20px] text-foreground"
                                  />
                                </View>
                              )}
                            </Each>
                          </View>
                        </View>
                      )}
                    </Each>
                  </View>
                </AppScroll>
              </If>

              <View class="border-t-[0.5px] border-hairline">
                <SheetFooter
                  testID="changelog-sheet"
                  confirm="知道了"
                  onConfirm={dismissAll}
                  leading={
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
                />
              </View>
            </View>
          </AppSheet>
        </>
      )}
    </If>
  );
}
