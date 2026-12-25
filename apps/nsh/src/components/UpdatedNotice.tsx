import { createMotion, Easing, effect, platform, reduceMotion, signal, Text, token, untracked, View } from "nsh";
import { Button, TextView } from "nsh/base";
import { Window } from "nsh/desktop";
import { getLocale, t } from "../i18n";
import {
  type ChannelReleasesMap,
  fetchAllChannelReleases,
  formatReleaseNoteItemMarkdown,
  parseReleaseMeta,
  parseStructuredReleaseNotes,
  type ReleaseChannelId,
  type ReleaseNoteKind,
  releasePageUrlForChannel,
  resolveLocalizedReleaseNotes,
} from "../lib/app-update";
import {
  appReleaseChannel,
  appReleasePageUrl,
  changelogOpen,
  clearUpdatedNotice,
  closeChangelogWindow,
  configuredUpdaterManifestUrls,
  getAppVersionInfo,
  updatedMeta,
  updatedTo,
} from "../store/app-store";
import { AppScroll } from "../ui/app-scroll";
import { AppSheet } from "../ui/app-sheet";
import { FloatingSurface } from "../ui/floating-primitives";
import { CheckSeal, Icon } from "../ui/icons";
import { Spinner } from "../ui/loading";
import { TooltipZoom } from "../ui/native-tooltip";
import { MacButton, SegmentedControl } from "../ui/primitives";
import { GithubLinkButton, SheetFooter } from "../ui/settings-parts";
import { desktopWindowTitleBar, TopBar } from "../ui/top-bar";

const SECTION_ICON: Record<ReleaseNoteKind, string> = {
  highlights: "sparkles",
  new: "plus",
  improved: "zap",
  fixed: "wrench",
  other: "layers",
};

const CHANNEL_OPTIONS: readonly { id: ReleaseChannelId; label: string }[] = [
  { id: "preview", label: "Preview" },
  { id: "canary", label: "Canary" },
  { id: "stable", label: "Stable" },
];

const CHANNEL_DISPLAY: Record<ReleaseChannelId, string> = {
  preview: "Preview",
  canary: "Canary",
  stable: "Stable",
};

const EMPTY_RELEASES: ChannelReleasesMap = { preview: [], canary: [], stable: [] };

export function ReleaseNotesBody(props: {
  title: string;
  version: string;
  channel: string;
  date?: string | null;
  notes: string | null | undefined;
  notesZh?: string | null | undefined;
  locale?: string | null;
  emptyText?: string;
}) {
  const effectiveLocale = () => props.locale ?? getLocale();
  const activeNotes = () => resolveLocalizedReleaseNotes(props.notes, props.notesZh, effectiveLocale());
  const sections = () => parseStructuredReleaseNotes(activeNotes(), effectiveLocale());
  const resolvedDate = () => props.date ?? parseReleaseMeta(activeNotes()).date ?? null;
  const subtitle = () => (resolvedDate() ? `${props.channel} · ${resolvedDate()}` : props.channel);

  return (
    <View class="gap-4">
      <View class="gap-1.5">
        <Text class="text-[18px] font-semibold leading-[24px] text-foreground">{props.title}</Text>
        <View class="flex-row items-center gap-2">
          <View class="rounded-full bg-foreground/[0.06] px-2 py-0.5">
            <Text class="font-mono text-[11.5px] font-medium text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>{props.version}</Text>
          </View>
          <Text class="text-[12px] text-muted-foreground">{subtitle()}</Text>
        </View>
      </View>

      <If
        when={sections().length > 0}
        else={
          <View class="py-4">
            <Text class="text-[13px] leading-[20px] text-muted-foreground">
              {props.emptyText ?? t("updatedNotice.emptyText")}
            </Text>
          </View>
        }
      >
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
      </If>
    </View>
  );
}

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
          {t("updatedNotice.updatedTo", { version: props.version })}
        </Text>
        <MacButton testID="updated-notice-open" label={t("updatedNotice.whatsNew")} class="h-[22px] rounded-full px-2.5 text-[12px]" onPress={props.onOpen} />
        <Button
          testID="updated-notice-close"
          accessibilityLabel={t("updatedNotice.close")}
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
  const locale = () => getLocale();
  const rawNotes = () => updatedMeta()?.notes ?? null;
  const rawNotesZh = () => updatedMeta()?.notesZh ?? null;
  const activeNotes = () => resolveLocalizedReleaseNotes(rawNotes(), rawNotesZh(), locale());
  const meta = () => parseReleaseMeta(activeNotes());

  const openChangelog = () => {
    sheetOpen.set(true);
  };

  const dismissAll = () => {
    sheetOpen.set(false);
    clearUpdatedNotice();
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
            label={meta().headline ?? t("updatedNotice.updatedTo", { version: version() })}
            width={540}
            onClose={dismissAll}
          >
            <View class="gap-4">
              <AppScroll testID="changelog-scroll" style={{ maxHeight: 420 }} class="pr-1">
                <ReleaseNotesBody
                  title={meta().headline ?? t("updatedNotice.updatedTo", { version: version() })}
                  version={version()}
                  channel={channel()}
                  date={meta().date}
                  notes={rawNotes()}
                  notesZh={rawNotesZh()}
                  locale={locale()}
                />
              </AppScroll>

              <View class="border-t-[0.5px] border-hairline">
                <SheetFooter
                  testID="changelog-sheet"
                  confirm={t("updatedNotice.gotIt")}
                  onConfirm={dismissAll}
                  leading={
                    <GithubLinkButton
                      testID="changelog-open-github"
                      tooltipTestID="tooltip-changelog-github"
                      url={releaseUrl()}
                      label={t("updatedNotice.viewGithub")}
                    />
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

export function ChangelogWindow() {
  const defaultChannel = (): ReleaseChannelId =>
    appReleaseChannel() === "Canary" ? "canary" : "preview";
  const selectedChannel = signal<ReleaseChannelId>(defaultChannel());
  const releases = signal<ChannelReleasesMap>(EMPTY_RELEASES);
  const loading = signal(false);
  const loaded = signal(false);
  const usedFallback = signal(false);

  const loadReleases = async (force = false) => {
    if (loading() || (loaded() && !force)) return;
    loading.set(true);
    try {
      const local = updatedMeta();
      const result = await fetchAllChannelReleases(fetch, {
        channel: defaultChannel(),
        version: local?.version ?? null,
        notes: local?.notes ?? null,
        notesZh: local?.notesZh ?? null,
        manifestUrls: configuredUpdaterManifestUrls(),
      });
      releases.set(result.releases);
      usedFallback.set(result.usedFallback);
      loaded.set(true);
    } finally {
      loading.set(false);
    }
  };

  let wasOpen = false;
  effect(() => {
    const open = changelogOpen();
    untracked(() => {
      if (open && !wasOpen) {
        queueMicrotask(() => {
          selectedChannel.set(defaultChannel());
          void loadReleases(false);
        });
      }
      wasOpen = open;
    });
  });

  const activeEntries = () => releases()[selectedChannel()];
  const currentVersion = () => {
    const v = getAppVersionInfo().version;
    return typeof v === "string" && v.trim().length > 0 ? v.trim() : null;
  };

  return (
    <Window
      id="changelog"
      open={changelogOpen()}
      onOpenChange={(e) => {
        if (!e.open) closeChangelogWindow();
      }}
      onClosePress={closeChangelogWindow}
      title={t("updatedNotice.changelogTitle")}
      defaultSize={{ width: 620, height: 680 }}
      minSize={{ width: 460, height: 400 }}
      backdrop={platform.os === "macos" ? "sidebar" : "none"}
      titleBar={desktopWindowTitleBar(platform.os)}
    >
      <TooltipZoom.Provider value={() => 1}>
        <View testID="changelog-window" class="flex-1 bg-background">
          <TopBar class="flex-row items-center justify-center px-20">
            <Text class="text-[13px] font-semibold text-foreground">{t("updatedNotice.changelogTitle")}</Text>
          </TopBar>

          <View class="border-b-[0.5px] border-hairline px-5 pb-3 pt-1">
            <SegmentedControl
              fullWidth
              value={selectedChannel()}
              testIDPrefix="changelog-tab"
              options={CHANNEL_OPTIONS}
              onChange={(id) => selectedChannel.set(id as ReleaseChannelId)}
            />
          </View>

          <AppScroll testID="changelog-window-scroll" fadeEdges class="min-h-0 flex-1" contentClass="px-6 pt-5 pb-10 gap-6">
            <If when={loading() && activeEntries().length === 0}>
              <View testID="changelog-window-loading" class="items-center justify-center gap-2 py-16">
                <Spinner size={18} />
                <Text class="text-[13px] text-muted-foreground">{t("updatedNotice.loading")}</Text>
              </View>
            </If>

            <If when={!(loading() && activeEntries().length === 0) && activeEntries().length > 0}>
              <Each of={activeEntries()} key={(entry) => `${entry.channel}:${entry.tag}:${entry.version}`}>
                {(entry, idx) => {
                  const activeNotes = () =>
                    resolveLocalizedReleaseNotes(entry().notes, entry().notesZh, getLocale());
                  const meta = () => parseReleaseMeta(activeNotes());
                  const date = () =>
                    entry().publishedAt ? entry().publishedAt!.slice(0, 10) : (meta().date ?? null);
                  const title = () =>
                    meta().headline ?? `Cairn ${CHANNEL_DISPLAY[entry().channel]} ${entry().version}`;
                  return (
                    <View class={idx() > 0 ? "border-t-[0.5px] border-hairline pt-6" : ""}>
                      <ReleaseNotesBody
                        title={title()}
                        version={entry().version}
                        channel={CHANNEL_DISPLAY[entry().channel]}
                        date={date()}
                        notes={entry().notes}
                        notesZh={entry().notesZh}
                        locale={getLocale()}
                      />
                    </View>
                  );
                }}
              </Each>
            </If>

            <If when={!loading() && activeEntries().length === 0}>
              <If
                when={selectedChannel() === "stable"}
                else={
                  <View testID="changelog-window-empty" class="items-center justify-center gap-3 py-16">
                    <Text class="text-[14px] font-medium text-foreground">{t("updatedNotice.emptyTitle")}</Text>
                    <Text class="text-center text-[13px] leading-[20px] text-muted-foreground">
                      {t("updatedNotice.emptyDetail")}
                    </Text>
                    <MacButton testID="changelog-window-retry" label={t("updatedNotice.reload")} onPress={() => void loadReleases(true)} />
                  </View>
                }
              >
                <View testID="changelog-window-stable-empty" class="items-center justify-center gap-3 py-16">
                  <View class="h-10 w-10 items-center justify-center rounded-full bg-foreground/[0.06]">
                    <Icon name="layers" size={18} tone="muted" />
                  </View>
                  <Text class="text-[15px] font-semibold text-foreground">{t("updatedNotice.stableEmptyTitle")}</Text>
                  <Text class="max-w-[340px] text-center text-[13px] leading-[20px] text-muted-foreground">
                    {t("updatedNotice.stableEmptyDetail")}
                  </Text>
                  <View class="flex-row items-center gap-2 pt-1">
                    <MacButton
                      testID="changelog-goto-preview"
                      label={t("updatedNotice.viewPreview")}
                      onPress={() => selectedChannel.set("preview")}
                    />
                    <MacButton
                      testID="changelog-goto-canary"
                      label={t("updatedNotice.viewCanary")}
                      onPress={() => selectedChannel.set("canary")}
                    />
                  </View>
                </View>
              </If>
            </If>
          </AppScroll>

          <View class="shrink-0 flex-row items-center justify-between border-t-[0.5px] border-hairline bg-background px-5 py-3">
            <GithubLinkButton
              testID="changelog-window-github"
              tooltipTestID="tooltip-changelog-window-github"
              url={releasePageUrlForChannel(selectedChannel())}
              label={t("updatedNotice.viewGithub")}
            />
            <View class="flex-row items-center gap-3">
              <If when={usedFallback()}>
                <Text class="text-[12px] text-muted-foreground">{t("updatedNotice.fallbackCache")}</Text>
              </If>
              <If when={currentVersion()}>
                {(version) => <Text class="text-[12px] text-muted-foreground">{t("updatedNotice.currentVersionLabel")} <Text class="font-mono" style={{ fontVariant: ["tabular-nums"] }}>{version()}</Text></Text>}
              </If>
            </View>
          </View>
        </View>
      </TooltipZoom.Provider>
    </Window>
  );
}
