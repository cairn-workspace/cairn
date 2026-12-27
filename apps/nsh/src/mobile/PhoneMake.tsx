import { STORAGE_KEYS } from "../lib/storage-keys";
import { Clipboard, colorScheme, Scroll, signal, Storage, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { shareViaNativeBridge } from "./phone-bridge";
import { focusComposer } from "../components/ConversationComposer";
import { openOutput } from "../components/MessageAttachments";
import { t } from "../i18n";
import { buildMakeItems, filterMakeItems, type MakeArtifactItem, type MakeCategory, type Output } from "../lib/outputs";
import { footRoom } from "../lib/phone";
import { popupMenu } from "../lib/popup-menu";
import { withLatinSpaces } from "../lib/task-standing";
import { showToast } from "../lib/toast";
import {
  artifactStatus,
  hostConfig,
  loadArtifactsForActiveView,
  localCopyOf,
  openReplyFile,
  openTaskApp,
  outputs,
  selectView,
  tasksBySection,
} from "../store/app-store";
import { Icon } from "../ui/icons";
import { LITERAL_TEXT } from "../ui/literal-text";
import { SkeletonRows } from "../ui/loading";
import { TopBar, TopBarScroll } from "../ui/top-bar";
import { goBack, phoneNav, selectPhoneRootTab } from "./phone-nav";

const HERO_DISMISSED_KEY = STORAGE_KEYS.PHONE_MAKE_HERO_DISMISSED;
const TOUCH_PX = 44;

const CATEGORIES: readonly {
  id: MakeCategory;
  labelKey: "phoneMake.filter.all" | "phoneMake.filter.pages" | "phoneMake.filter.docs" | "phoneMake.filter.code";
  hasChevron: boolean;
}[] = [
  { id: "all", labelKey: "phoneMake.filter.all", hasChevron: false },
  { id: "pages", labelKey: "phoneMake.filter.pages", hasChevron: true },
  { id: "docs", labelKey: "phoneMake.filter.docs", hasChevron: true },
  { id: "code", labelKey: "phoneMake.filter.code", hasChevron: true },
];

function iconForItem(item: MakeArtifactItem): string {
  if (item.output.type === "app") return "layers";
  if (item.output.type === "image") return "image";
  if (item.category === "pages") return "globe";
  if (item.category === "code") return "file-code";
  return "file-text";
}

function shareUrlForOutput(output: Output): string {
  const base = hostConfig()?.url?.replace(/\/+$/, "") ?? "";
  if (output.attachmentId && base) return `${base}/api/attachments/${output.attachmentId}`;
  return output.name;
}

function openOutputItem(output: Output) {
  if (output.todoId) return openTaskApp(output.todoId);
  if (output.item?.kind === "file" && !output.artifact) return void openReplyFile(output.item);
  openOutput(output);
}

async function shareOutputItem(output: Output) {
  const host = hostConfig();
  const ext = output.item && output.item.kind === "file"
    ? output.item.ext
    : output.name.includes(".")
      ? output.name.slice(output.name.lastIndexOf(".") + 1)
      : "html";
  let files: string[] | undefined;
  if (host && output.attachmentId) {
    try {
      files = [await localCopyOf(host, { attachmentId: output.attachmentId, label: output.name, ext })];
    } catch {}
  }
  const result = await shareViaNativeBridge({ title: output.name, url: shareUrlForOutput(output), files });
  if (result.via === "clipboard-fallback") showToast(t("phoneMake.copiedLink"));
}

function openMoreMenu(item: MakeArtifactItem) {
  popupMenu([
    { label: t("phoneMake.action.preview"), onSelect: () => openOutputItem(item.output) },
    {
      label: t("phoneMake.action.copyLink"),
      onSelect: () => {
        void Clipboard.writeText(shareUrlForOutput(item.output));
        showToast(t("phoneMake.copiedLink"));
      },
    },
    { type: "separator" },
    { label: t("phoneMake.action.share"), onSelect: () => void shareOutputItem(item.output) },
  ]);
}

function StackedCardsIllustration(props: { dark: boolean }) {
  const backBg = props.dark ? "#5A2E20" : "#E8C4B8";
  const midBg = props.dark ? "#945139" : "#D68A6E";
  const frontBg = props.dark ? "#B44D34" : "#C85A3D";
  const lineBg = props.dark ? "rgba(255,255,255,0.45)" : "rgba(255,255,255,0.85)";
  return (
    <View class="h-[68px] w-[92px] items-center justify-center">
      <View style={{ position: "absolute", top: 4, left: 16, width: 48, height: 54, borderRadius: 10, borderCurve: "continuous", backgroundColor: backBg }} />
      <View style={{ position: "absolute", top: 8, left: 24, width: 48, height: 54, borderRadius: 10, borderCurve: "continuous", backgroundColor: midBg }} />
      <View style={{ position: "absolute", top: 12, left: 32, width: 48, height: 54, borderRadius: 10, borderCurve: "continuous", backgroundColor: frontBg, padding: 9, gap: 5 }}>
        <View style={{ height: 4, width: 22, borderRadius: 2, backgroundColor: lineBg }} />
        <View style={{ height: 3, width: 28, borderRadius: 2, backgroundColor: lineBg, opacity: 0.7 }} />
        <View style={{ height: 3, width: 18, borderRadius: 2, backgroundColor: lineBg, opacity: 0.55 }} />
      </View>
    </View>
  );
}

export function PhoneMake(props: { bottomInset?: number } = {}) {
  const dark = () => colorScheme() === "dark";
  const heroDismissed = signal(false);
  const category = signal<MakeCategory>("all");
  const sortByName = signal(false);
  const searchVisible = signal(false);
  const query = signal("");

  void Storage.getItem(HERO_DISMISSED_KEY).then((saved) => {
    if (saved === "1") heroDismissed.set(true);
  }).catch(() => {});

  if (outputs().length === 0 && artifactStatus() !== "loading") void loadArtifactsForActiveView();

  const dismissHero = () => {
    heroDismissed.set(true);
    void Storage.setItem(HERO_DISMISSED_KEY, "1").catch(() => {});
  };
  const startNewFile = () => {
    selectView({ kind: "coordinator" });
    setTimeout(focusComposer, 400);
  };
  const hasNotice = () => tasksBySection().some((s) => (s.id === "needs_input" || s.id === "failed") && s.items.length > 0);
  const visibleItems = () => {
    const filtered = filterMakeItems(buildMakeItems(outputs()), category(), query());
    return sortByName() ? [...filtered].sort((a, b) => a.title.localeCompare(b.title)) : filtered;
  };
  const featured = () => visibleItems()[0] ?? null;
  const rest = () => visibleItems().slice(1);
  const canvasBg = () => (dark() ? "#000000" : undefined);
  const cardBg = () => (dark() ? "#1C1C1E" : undefined);
  const pillActiveBg = () => (dark() ? "#2C2C2E" : undefined);
  const hairline = () => (dark() ? "rgba(255,255,255,0.12)" : "rgba(0,0,0,0.08)");
  const primaryInk = () => (dark() ? "#FFFFFF" : undefined);
  const secondaryInk = () => (dark() ? "#AEAEB2" : undefined);

  return (
    <View testID="phone-make" class="flex-1 bg-background" style={canvasBg() ? { backgroundColor: canvasBg() } : undefined}>
      <View style={{ pointerEvents: "none", position: "absolute", top: 0, left: 0, right: 0, height: 280, backgroundColor: dark() ? "rgba(148, 81, 57, 0.16)" : "rgba(180, 77, 52, 0.06)" }} />
      <TopBar>
        <View class="flex-1 flex-row items-center justify-between">
          <Button testID="phone-make-menu" accessibilityLabel={t("phone.back")} onPress={() => (phoneNav.routes().length > 1 ? goBack() : selectPhoneRootTab("chat"))} class="items-center justify-center rounded-full" style={{ width: TOUCH_PX, height: TOUCH_PX, backgroundColor: dark() ? "#1C1C1E" : "rgba(0,0,0,0.06)", borderWidth: 0.5, borderColor: hairline() }}>
            <View class="gap-[5px]">
              <View class="h-[2px] w-[16px] rounded-full bg-foreground" style={primaryInk() ? { backgroundColor: primaryInk() } : undefined} />
              <View class="h-[2px] w-[12px] rounded-full bg-foreground" style={primaryInk() ? { backgroundColor: primaryInk() } : undefined} />
            </View>
            <If when={hasNotice()}>
              <View style={{ position: "absolute", top: 7, right: 7, width: 8, height: 8, borderRadius: 4, backgroundColor: "#FF5A36" }} />
            </If>
          </Button>
          <Text testID="phone-make-title" class="text-[17px] font-semibold text-foreground" style={{ color: primaryInk(), numberOfLines: 1 }}>{t("phoneMake.title")}</Text>
          <View class="flex-row items-center rounded-full" style={{ height: TOUCH_PX, backgroundColor: dark() ? "#1C1C1E" : "rgba(0,0,0,0.06)", borderWidth: 0.5, borderColor: hairline() }}>
            <Button testID="phone-make-search-toggle" accessibilityLabel={t("phone.search")} onPress={() => searchVisible.set(!searchVisible())} class="items-center justify-center rounded-full" style={{ width: TOUCH_PX, height: TOUCH_PX }}>
              <Icon name="search" size={18} color={primaryInk()} tone={primaryInk() ? undefined : "fg"} />
            </Button>
            <Button testID="phone-make-new" accessibilityLabel={t("phoneMake.newAction")} onPress={startNewFile} class="items-center justify-center rounded-full" style={{ width: TOUCH_PX, height: TOUCH_PX }}>
              <Icon name="compose" size={18} color={primaryInk()} tone={primaryInk() ? undefined : "fg"} />
            </Button>
          </View>
        </View>
      </TopBar>
      <TopBarScroll testID="phone-make-scroll" surface="translucent" contentClass="px-4 pt-3 gap-4" foot={props.bottomInset} contentStyle={{ paddingBottom: (props.bottomInset ?? footRoom()) + 36 }}>
        <If when={searchVisible()}>
          <View class="flex-row items-center gap-2 rounded-[14px] px-3" style={{ minHeight: TOUCH_PX, backgroundColor: dark() ? "#2C2C2E" : undefined, borderWidth: 0.5, borderColor: hairline(), borderCurve: "continuous" }}>
            <Icon name="search" size={16} color={secondaryInk()} tone={secondaryInk() ? undefined : "muted"} />
            <Input testID="phone-make-search-input" {...LITERAL_TEXT} value={query()} onChange={(e) => query.set(e.value)} placeholder={t("phoneMake.searchPlaceholder")} class="min-w-0 flex-1 text-[15px] text-foreground" />
          </View>
        </If>

        <If when={!heroDismissed()}>
          <View testID="phone-make-hero" class="items-center rounded-[20px] px-4 pb-5 pt-4" style={{ backgroundColor: dark() ? "#1E1210" : "#FDF2EE", borderWidth: 0.5, borderColor: dark() ? "rgba(245, 124, 84, 0.28)" : "rgba(194, 74, 36, 0.2)", borderCurve: "continuous" }}>
            <Button testID="phone-make-hero-dismiss" accessibilityLabel={t("phoneMake.dismissHero")} onPress={dismissHero} class="items-center justify-center rounded-full" style={{ position: "absolute", top: 4, right: 4, width: TOUCH_PX, height: TOUCH_PX }}>
              <Icon name="close" size={16} color={secondaryInk()} tone={secondaryInk() ? undefined : "muted"} />
            </Button>
            <StackedCardsIllustration dark={dark()} />
            <View class="mt-2 flex-row items-center gap-1.5 px-2">
              <Icon name="sparkles" size={15} color={dark() ? "#F57C54" : "#C24A24"} />
              <Text class="text-[15px] font-medium" style={{ color: dark() ? "#F57C54" : "#C24A24", numberOfLines: 1 }}>{t("phoneMake.heroCopy")}</Text>
            </View>
          </View>
        </If>

        <View testID="phone-make-filters" class="flex-row items-center gap-2">
          <Scroll horizontal class="min-w-0 flex-1" contentClass="flex-row items-center gap-2 pr-2">
            <Each of={CATEGORIES} key={(c) => c.id}>
              {(cat) => {
                const active = () => category() === cat().id;
                return (
                  <Button testID={`phone-make-filter-${cat().id}`} selected={active()} onPress={() => category.set(cat().id)} class="flex-row items-center justify-center gap-1 rounded-full px-4" style={{ minHeight: TOUCH_PX, backgroundColor: active() ? pillActiveBg() : cardBg(), borderWidth: 0.5, borderColor: active() ? (dark() ? "rgba(255,255,255,0.28)" : "rgba(0,0,0,0.2)") : hairline() }}>
                    <Text class={`text-[14px] ${active() ? "font-semibold text-foreground" : "text-muted-foreground"}`} style={{ color: active() ? primaryInk() : secondaryInk(), numberOfLines: 1 }}>{t(cat().labelKey)}</Text>
                    <If when={cat().hasChevron}>
                      <Icon name="chevron-down" size={12} color={active() ? primaryInk() : secondaryInk()} tone={primaryInk() ? undefined : "muted"} />
                    </If>
                  </Button>
                );
              }}
            </Each>
          </Scroll>
          <Button testID="phone-make-sort" accessibilityLabel={sortByName() ? t("phoneMake.sortName") : t("phoneMake.sortRecent")} onPress={() => sortByName.set(!sortByName())} class="shrink-0 items-center justify-center rounded-full" style={{ width: TOUCH_PX, height: TOUCH_PX, backgroundColor: sortByName() ? pillActiveBg() : cardBg(), borderWidth: 0.5, borderColor: hairline() }}>
            <Icon name="list-filter" size={18} color={primaryInk()} tone={primaryInk() ? undefined : "fg"} />
          </Button>
        </View>
        <If when={artifactStatus() === "loading" && visibleItems().length === 0}>
          <SkeletonRows label={t("phone.loading")} />
        </If>

        <If when={artifactStatus() !== "loading" && visibleItems().length === 0}>
          <View testID="phone-make-empty" class="items-center gap-2 rounded-[18px] px-5 py-8" style={{ backgroundColor: cardBg(), borderWidth: 0.5, borderColor: hairline(), borderCurve: "continuous" }}>
            <Icon name="file-text" size={24} color={secondaryInk()} tone={secondaryInk() ? undefined : "muted"} />
            <Text class="text-[16px] font-semibold text-foreground" style={primaryInk() ? { color: primaryInk() } : undefined}>{t("phoneMake.emptyTitle")}</Text>
            <Text class="text-center text-[13px] text-muted-foreground" style={secondaryInk() ? { color: secondaryInk() } : undefined}>{t("phoneMake.emptyDetail")}</Text>
            <If when={category() !== "all" || query().trim().length > 0}>
              <Button testID="phone-make-empty-reset" onPress={() => { category.set("all"); query.set(""); }} class="mt-2 items-center justify-center rounded-full px-5" style={{ minHeight: TOUCH_PX, backgroundColor: pillActiveBg() ?? "rgba(0,0,0,0.08)" }}>
                <Text class="text-[14px] font-medium text-foreground" style={primaryInk() ? { color: primaryInk() } : undefined}>{t("phoneMake.emptyReset")}</Text>
              </Button>
            </If>
          </View>
        </If>

        <View testID="phone-make-list" class="gap-3">
          <If when={featured()}>
            {(first) => (
              <View testID={`phone-make-featured-${first().key}`} role="button" accessibilityLabel={first().title} onPress={() => openOutputItem(first().output)} class="flex-row items-center gap-3 rounded-[18px] p-3" style={{ backgroundColor: cardBg(), borderWidth: 0.5, borderColor: hairline(), borderCurve: "continuous" }}>
                <View class="h-[56px] w-[56px] shrink-0 items-center justify-center rounded-[12px]" style={{ backgroundColor: dark() ? "#2C2C2E" : "rgba(0,0,0,0.05)", borderCurve: "continuous" }}>
                  <Icon name={iconForItem(first())} size={24} color={dark() ? "#F57C54" : "#C24A24"} />
                </View>
                <View class="min-w-0 flex-1 gap-1">
                  <Text class="text-[16px] font-semibold text-foreground" style={{ color: primaryInk(), numberOfLines: 1 }}>{withLatinSpaces(first().title)}</Text>
                  <Text class="text-[13px] text-muted-foreground" style={{ color: secondaryInk(), fontVariant: ["tabular-nums"], numberOfLines: 2 }}>{`${first().badge} · ${first().meta}`}</Text>
                </View>
                <Button testID={`phone-make-more-${first().key}`} accessibilityLabel={t("phoneMake.moreActions")} onPress={() => openMoreMenu(first())} class="shrink-0 items-center justify-center rounded-full" style={{ width: TOUCH_PX, height: TOUCH_PX }}>
                  <Icon name="ellipsis-vertical" size={18} color={secondaryInk()} tone={secondaryInk() ? undefined : "muted"} />
                </Button>
              </View>
            )}
          </If>

          <If when={rest().length > 0}>
            <View class="overflow-hidden rounded-[18px]" style={{ backgroundColor: cardBg(), borderWidth: 0.5, borderColor: hairline(), borderCurve: "continuous" }}>
              <Each of={rest()} key={(item) => item.key}>
                {(item, index) => (
                  <View>
                    <If when={index() > 0}>
                      <View class="ml-[64px]" style={{ height: 0.5, backgroundColor: hairline() }} />
                    </If>
                    <View testID={`phone-make-row-${item().key}`} role="button" accessibilityLabel={item().title} onPress={() => openOutputItem(item().output)} class="min-h-[60px] flex-row items-center gap-3 px-3 py-2">
                      <View class="h-[40px] w-[40px] shrink-0 items-center justify-center rounded-[10px]" style={{ backgroundColor: dark() ? "#2C2C2E" : "rgba(0,0,0,0.05)", borderCurve: "continuous" }}>
                        <Icon name={iconForItem(item())} size={18} color={primaryInk()} tone={primaryInk() ? undefined : "fg"} />
                      </View>
                      <View class="min-w-0 flex-1 gap-0.5">
                        <Text class="text-[15px] font-medium text-foreground" style={{ color: primaryInk(), numberOfLines: 1 }}>{withLatinSpaces(item().title)}</Text>
                        <Text class="text-[13px] text-muted-foreground" style={{ color: secondaryInk(), fontVariant: ["tabular-nums"], numberOfLines: 1 }}>{`${item().badge} · ${item().meta}`}</Text>
                      </View>
                      <Button testID={`phone-make-more-${item().key}`} accessibilityLabel={t("phoneMake.moreActions")} onPress={() => openMoreMenu(item())} class="shrink-0 items-center justify-center rounded-full" style={{ width: TOUCH_PX, height: TOUCH_PX }}>
                        <Icon name="ellipsis-vertical" size={18} color={secondaryInk()} tone={secondaryInk() ? undefined : "muted"} />
                      </Button>
                    </View>
                  </View>
                )}
              </Each>
            </View>
          </If>
        </View>
      </TopBarScroll>
    </View>
  );
}
