import { colorScheme, createAnimatedValue, Easing, effect, reduceMotion, signal, Text, View } from "nsh";
import { GLYPHS } from "../ui/glyph-registry";
import { Mark } from "../ui/icons";
import { TOP_BAR_HEIGHT } from "../ui/scroll-edge";

export const fileDropActive = signal(false);

function fanIconsUri(dark: boolean): string {
  const ink = dark ? "#E4E4E7" : "#4B5563";
  const imgBody = (GLYPHS.image ?? "").replaceAll("currentColor", ink);
  const fileBody = (GLYPHS.file ?? "").replaceAll("currentColor", ink);
  const folderBody = (GLYPHS.folder ?? "").replaceAll("currentColor", ink);
  return (
    "data:image/svg+xml," +
    encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" width="144" height="58" viewBox="0 0 144 58" fill="none">` +
        `<defs><filter id="ds" x="-25%" y="-25%" width="150%" height="160%"><feDropShadow dx="0" dy="2" stdDeviation="2.2" flood-color="#000000" flood-opacity="${dark ? "0.35" : "0.10"}"/></filter></defs>` +
        `<g filter="url(#ds)">` +
        `<g transform="translate(30 30) rotate(-13) scale(2.15) translate(-8 -8)">${imgBody}</g>` +
        `<g transform="translate(72 26) scale(2.25) translate(-8 -8)">${fileBody}</g>` +
        `<g transform="translate(114 31) rotate(13) scale(2.15) translate(-8 -8)">${folderBody}</g>` +
        `</g></svg>`,
    )
  );
}

export function FileDropOverlay(props: { active: boolean }) {
  const opacity = createAnimatedValue(props.active ? 1 : 0);
  effect(() => {
    const target = props.active ? 1 : 0;
    if (reduceMotion()) {
      opacity.set(target);
      return;
    }
    void opacity.timing(target, {
      duration: props.active ? 160 : 120,
      easing: Easing.out(Easing.cubic),
    });
  });

  return (
    <If when={props.active}>
      <View
        testID="file-drop-overlay"
        style={{
          position: "absolute",
          top: TOP_BAR_HEIGHT,
          right: 0,
          bottom: 0,
          left: 0,
          pointerEvents: "none",
          opacity,
          zIndex: 45,
        }}
      >
        <View
          class="bg-background/15"
          style={{
            position: "absolute",
            top: 0,
            right: 0,
            bottom: 0,
            left: 0,
            backdropFilter: "blur(11px)",
            maskImage: "linear-gradient(180deg, #000 0%, #000 100%)",
          }}
        />
        <View class="flex-1 items-center justify-center gap-3">
          <Mark src={fanIconsUri(colorScheme() === "dark")} style={{ width: 144, height: 58 }} />
          <Text class="text-[16.5px] font-semibold text-foreground tracking-[-0.015em]">
            上传到当前对话
          </Text>
        </View>
      </View>
    </If>
  );
}
