import { cleanup, createMotion, Easing, effect, signal, untracked, View } from "nsh";
import { sidebarOpen, sidebarWidth } from "../store/app-store";
import { PEEK_SHADOW } from "../ui/surface-tokens";
import { Sidebar } from "./Sidebar";

const EDGE_PX = 6;
const TITLE_BAR_PX = 52;
const OPEN_AFTER_MS = 120;
const CLOSE_AFTER_MS = 240;
const MOVE_MS = 180;

export function SidebarPeek() {
  const wanted = signal(false);
  const mounted = signal(false);
  const motion = createMotion({ initial: { translateX: -untracked(sidebarWidth) } });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const want = (next: boolean, after: number) => {
    clearTimeout(timer);
    timer = setTimeout(() => wanted.set(next), after);
  };
  cleanup(() => clearTimeout(timer));

  effect(() => {
    if (!sidebarOpen()) return;
    untracked(() => {
      clearTimeout(timer);
      wanted.set(false);
      mounted.set(false);
    });
  });
  effect(() => {
    if (!wanted()) return;
    untracked(() => {
      mounted.set(true);
      void motion.play({ duration: MOVE_MS, easing: Easing.out(Easing.cubic), keyframes: { translateX: [-sidebarWidth(), 0] } });
    });
  });
  effect(() => {
    if (wanted() || !untracked(mounted)) return;
    untracked(() => {
      void motion
        .play({ duration: MOVE_MS, easing: Easing.in(Easing.cubic), keyframes: { translateX: [0, -sidebarWidth()] } })
        .then(({ finished }) => {
          if (finished && !wanted()) mounted.set(false);
        });
    });
  });

  return (
    <If when={!sidebarOpen()}>
      <View
        testID="sidebar-peek-edge"
        onMouseEnter={() => want(true, OPEN_AFTER_MS)}
        onMouseLeave={() => want(false, CLOSE_AFTER_MS)}
        style={{
          position: "absolute",
          left: 0,
          top: mounted() ? 0 : TITLE_BAR_PX,
          bottom: 0,
          width: mounted() ? sidebarWidth() : EDGE_PX,
        }}
      >
        <If when={mounted()}>
          <View testID="sidebar-peek" class="flex-1" style={{ boxShadow: PEEK_SHADOW, ...motion.style }}>
            <Sidebar />
          </View>
        </If>
      </View>
    </If>
  );
}
