import { cleanup, createMotion, Easing, effect, keymap, Scroll, signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { phaseLabel } from "../lib/format";
import {
  activateRightTab,
  rightTabs,
  activeProjects,
  activeTodos,
  openOnboarding,
  openSettings,
  searchOpen,
  selectView,
  setRightTab,
} from "../store/app-store";
import { CairnMark, Icon } from "../ui/icons";
import { glassPanelStyle, KeyCap } from "../ui/primitives";

export function SearchPalette() {
  const query = signal("");
  const cardMotion = createMotion({ initial: { opacity: 0, scale: 0.96, translateY: -8 } });

  effect(() => {
    if (!searchOpen()) return;
    const close = () => searchOpen.set(false);
    cleanup(keymap.bind({ escape: close, "mod+k": close }, { when: "always" }));
  });

  effect(() => {
    if (searchOpen()) {
      query.set("");
      void cardMotion.play({
        duration: 160,
        easing: Easing.out(Easing.cubic),
        keyframes: { opacity: [0, 1], scale: [0.96, 1], translateY: [-8, 0] },
      });
    }
  });

  const results = () => {
    const q = query().trim().toLowerCase();
    if (searchOpen() === "tabs") {
      return rightTabs().map((tab, i) => ({
        id: tab.id, title: tab.title, subtitle: `标签页 ${i + 1}`, icon: "layers",
        run: () => activateRightTab(tab.id),
      })).filter((item) => item.title.toLowerCase().includes(q) || item.subtitle.includes(q));
    }
    const items: { id: string; title: string; subtitle: string; icon: string; run: () => void }[] = [
      {
        id: "coord",
        title: "Coordinator",
        subtitle: "主会话",
        icon: "cairn",
        run: () => selectView({ kind: "coordinator" }),
      },
      ...activeProjects().map((p) => ({
        id: `proj-${p.id}`,
        title: p.name,
        subtitle: "项目总管",
        icon: "folder",
        run: () => selectView({ kind: "project", projectId: p.id }),
      })),
      ...activeTodos().slice(0, 20).map((t) => ({
        id: `todo-${t.id}`,
        title: t.title,
        subtitle: phaseLabel(t.phase),
        icon: "sparkles",
        run: () => selectView({ kind: "worker", todoId: t.id, projectId: t.projectId }),
      })),
      {
        id: "act-term",
        title: "打开 Terminal 终端",
        subtitle: "右侧面板",
        icon: "terminal",
        run: () => setRightTab("terminal"),
      },
      {
        id: "act-settings",
        title: "打开设置",
        subtitle: "⌘ ,",
        icon: "settings",
        run: () => openSettings("account"),
      },
      {
        id: "act-onboard",
        title: "重新体验引导流程",
        subtitle: "⌘ ⇧ G",
        icon: "sparkles",
        run: () => openOnboarding(),
      },
    ];
    if (!q) return items.slice(0, 10);
    return items
      .filter((i) => i.title.toLowerCase().includes(q) || i.subtitle.toLowerCase().includes(q))
      .slice(0, 12);
  };

  return (
    <If when={searchOpen()}>
      <View
        testID="search-palette-overlay"
        style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0, zIndex: 40 }}
        class="items-center pt-20"
      >
        <Button
          accessibilityLabel="关闭搜索"
          onPress={() => searchOpen.set(false)}
          class="bg-black/30"
          style={{ position: "absolute", top: 0, right: 0, bottom: 0, left: 0 }}
        />
        <View
          style={{ ...glassPanelStyle, ...cardMotion.style }}
          class="w-[560px] max-h-[460px] rounded-2xl border border-glass-border bg-popover/75 shadow-2xl overflow-hidden"
        >
          <View class="h-12 px-3.5 border-b border-hairline flex-row items-center gap-2.5">
            <Icon name="search" size={16} tone="muted" />
            <Input
              testID="search-palette-input"
              autoFocus
              value={query()}
              onChange={(e) => query.set(e.value)}
              placeholder={searchOpen() === "tabs" ? "搜索右侧标签页…" : "搜索项目、任务、会话或操作…"}
              onSubmit={() => {
                const first = results()[0];
                if (searchOpen() === "tabs" && first) {
                  searchOpen.set(false);
                  first.run();
                }
              }}
              class="flex-1 text-[15px] text-foreground"
            />
            <Button
              testID="search-palette-close"
              accessibilityLabel="关闭搜索面板"
              onPress={() => searchOpen.set(false)}
              class="active:scale-95 transition-transform"
            >
              <KeyCap label="Esc" />
            </Button>
          </View>
          <Scroll class="max-h-[340px]" contentClass="p-1.5 gap-0.5">
            <If when={results().length === 0}>
              <Text class="px-3 py-6 text-center text-[14px] text-muted-foreground">未找到匹配项</Text>
            </If>
            <Each of={results()} key={(r) => r.id}>
              {(item) => (
                <Button
                  onPress={() => {
                    searchOpen.set(false);
                    item().run();
                  }}
                  class="h-10 flex-row items-center gap-2.5 rounded-lg px-2.5 hover:bg-sidebar-accent active:scale-[0.99] transition-all duration-100"
                >
                  <If when={item().icon === "cairn"}>
                    <CairnMark size={15} tone="fg" />
                  </If>
                  <If when={item().icon !== "cairn"}>
                    <Icon name={item().icon} size={17} tone="muted" />
                  </If>
                  <Text class="flex-1 text-[14px] text-foreground" style={{ numberOfLines: 1 }}>
                    {item().title}
                  </Text>
                  <Text class="text-[12.5px] text-muted-foreground shrink-0">{item().subtitle}</Text>
                </Button>
              )}
            </Each>
          </Scroll>
        </View>
      </View>
    </If>
  );
}
