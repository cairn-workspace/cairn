import { Graphics } from "cairn/native";
import { isWebPlatform } from "../lib/platform/index";
import { colorScheme, context, Shader, shadersAvailable, signal, View } from "nsh";
import { LIQUID_GLASS } from "./liquid-glass";
import { GLASS_PANE } from "./surface-tokens";

export const InPopupWindow = context(false);

const refused = signal(false);

let cachedHasCard: boolean | undefined;

function hasCard(): boolean {
  if (isWebPlatform()) return true;
  if (cachedHasCard === undefined) cachedHasCard = Boolean(Graphics?.hasCard?.());
  return cachedHasCard;
}

export const glassRefused = (): boolean => refused() || !shadersAvailable() || !hasCard();

export function GlassFill(props: { corner: number; pressable?: boolean; frosted?: boolean }) {
  if (GLASS_PANE.system) return null;
  const popup = InPopupWindow();
  const ready = signal(false);
  const box = () => ({ borderRadius: props.corner, pointerEvents: "none" as const });
  const fallbackOnly = () => glassRefused() || Boolean(props.frosted);
  return (
    <>
      <View class="absolute inset-0" style={[box(), { boxShadow: GLASS_PANE.edge }]} />
      <If
        when={popup}
        else={
          <If
            when={fallbackOnly()}
            else={
              <>
                <If when={!ready()}>
                  <View testID="glass-fill-frosted" class="absolute inset-0 bg-glass-fill" style={[GLASS_PANE.frosted, box()]} />
                </If>
                <Shader
                  testID="glass-fill-shader"
                  source={LIQUID_GLASS}
                  uniforms={{ ...GLASS_PANE.lens[colorScheme() === "dark" ? "dark" : "light"], corner: props.corner }}
                  onReady={() => ready.set(true)}
                  onError={() => refused.set(true)}
                  class="absolute inset-0"
                  style={{ pointerEvents: "none" }}
                />
              </>
            }
          >
            <View testID="glass-fill-frosted" class="absolute inset-0 bg-glass-fill" style={[GLASS_PANE.frosted, box()]} />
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
