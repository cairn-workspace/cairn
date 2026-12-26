import { type AnimatedNode, type Bounds, colorScheme, context, Shader, shadersAvailable, signal, View } from "nsh";
import { GROWING_GLASS, LIQUID_GLASS } from "./liquid-glass";
import { GLASS_PANE } from "./surface-tokens";

export const InPopupWindow = context(false);

const refused = signal(false);
export const glassRefused = (): boolean => refused() || !shadersAvailable();

export function GlassFill(props: { corner: number; pressable?: boolean; frosted?: boolean }) {
  if (GLASS_PANE.system) return null;
  const popup = InPopupWindow();
  const box = () => ({ borderRadius: props.corner, pointerEvents: "none" as const });
  return (
    <>
      <View class="absolute inset-0" style={[box(), { boxShadow: GLASS_PANE.edge }]} />
      <If
        when={popup}
        else={
          <If
            when={glassRefused() || props.frosted}
            else={
              <Shader
                source={LIQUID_GLASS}
                uniforms={{ ...GLASS_PANE.lens[colorScheme() === "dark" ? "dark" : "light"], corner: props.corner }}
                onError={() => refused.set(true)}
                class="absolute inset-0"
                style={{ pointerEvents: "none" }}
              />
            }
          >
            <View class="absolute inset-0 bg-glass-fill" style={[GLASS_PANE.frosted, box()]} />
          </If>
        }
      >
        <View class="absolute inset-0 bg-popover border border-glass-border" style={box()} />
      </If>
      <If when={props.pressable}>
        <View class="absolute inset-0 group-hover:bg-foreground/[0.055] group-active:bg-foreground/[0.14]" style={box()} />
      </If>
    </>
  );
}

const GLASS_REACH = 56;

const MENU_LENS = { frost: 7.5, bend: 36, band: 22 };

export function GrowingGlass(props: { button: Bounds; menu: Bounds; corner: number; grown: AnimatedNode; onReady: () => void }) {
  const reach = () => {
    const left = Math.min(props.button.origin.x, props.menu.origin.x) - GLASS_REACH;
    const top = Math.min(props.button.origin.y, props.menu.origin.y) - GLASS_REACH;
    const right = Math.max(props.button.origin.x + props.button.size.width, props.menu.origin.x + props.menu.size.width) + GLASS_REACH;
    const bottom = Math.max(props.button.origin.y + props.button.size.height, props.menu.origin.y + props.menu.size.height) + GLASS_REACH;
    return { left, top, width: right - left, height: bottom - top };
  };
  const within = (box: Bounds): [number, number, number, number] => [box.origin.x - reach().left, box.origin.y - reach().top, box.size.width, box.size.height];
  return (
    <If
      when={glassRefused()}
      else={
        <Shader
          testID="growing-glass"
          source={GROWING_GLASS}
          uniforms={{
            ...GLASS_PANE.lens[colorScheme() === "dark" ? "dark" : "light"],
            ...MENU_LENS,
            button: within(props.button),
            menu: within(props.menu),
            corner: props.corner,
            shadow: colorScheme() === "dark" ? 0.45 : 0.12,
            grown: props.grown,
          }}
          onReady={props.onReady}
          onError={() => refused.set(true)}
          style={{ position: "absolute", ...reach(), pointerEvents: "none" }}
        />
      }
    >
      <View
        class="absolute bg-glass-fill"
        style={[GLASS_PANE.frosted, { left: props.menu.origin.x, top: props.menu.origin.y, width: props.menu.size.width, height: props.menu.size.height, borderRadius: props.corner, pointerEvents: "none" }]}
      />
    </If>
  );
}

export function WarmGlass() {
  if (GLASS_PANE.system) return null;
  return (
    <If when={!glassRefused()}>
      <Shader
        source={GROWING_GLASS}
        uniforms={{ ...GLASS_PANE.lens.light, ...MENU_LENS, button: [-99, -99, 1, 1], menu: [-99, -99, 1, 1], corner: 0, shadow: 0, grown: 0 }}
        onError={() => refused.set(true)}
        style={{ position: "absolute", left: 0, top: 0, width: 1, height: 1, pointerEvents: "none" }}
      />
    </If>
  );
}
