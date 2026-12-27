import { Graphics } from "cairn/native";
import { type AnimatedNode, type Bounds, colorScheme, context, type JSX, platform, Shader, shadersAvailable, signal, View } from "nsh";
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

const AWAY: [number, number, number, number] = [-999, -999, 1, 1];

const hasCard = platform.os === "web" || Graphics.hasCard();

export const growsAsGlass = (): boolean => hasCard && !glassRefused();

export function GrowingGlass(props: { button: Bounds | null; menu: Bounds | null; corner: number; grown: AnimatedNode; onReady: () => void; children?: JSX.Element }) {
  if (GLASS_PANE.system) return null;
  const reach = () => {
    const { button, menu } = props;
    if (!button || !menu) return { left: 0, top: 0, width: 1, height: 1 };
    const left = Math.min(button.origin.x, menu.origin.x) - GLASS_REACH;
    const top = Math.min(button.origin.y, menu.origin.y) - GLASS_REACH;
    const right = Math.max(button.origin.x + button.size.width, menu.origin.x + menu.size.width) + GLASS_REACH;
    const bottom = Math.max(button.origin.y + button.size.height, menu.origin.y + menu.size.height) + GLASS_REACH;
    return { left, top, width: right - left, height: bottom - top };
  };
  const within = (box: Bounds | null): [number, number, number, number] => (box ? [box.origin.x - reach().left, box.origin.y - reach().top, box.size.width, box.size.height] : AWAY);
  return (
    <If
      when={!growsAsGlass()}
      else={
        <Shader
          testID={props.menu ? "growing-glass" : undefined}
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
          style={{ position: "absolute", ...reach(), pointerEvents: props.menu ? "box-none" : "none" }}
        >
          <View style={{ position: "absolute", left: -reach().left, top: -reach().top, pointerEvents: "box-none" }}>{props.children}</View>
        </Shader>
      }
    >
      {props.children}
    </If>
  );
}
