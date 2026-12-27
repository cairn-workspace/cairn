import { colorScheme, context, Shader, signal, View } from "nsh";
import { LIQUID_GLASS } from "./liquid-glass";
import { GLASS_PANE } from "./surface-tokens";

export const InPopupWindow = context(false);

const refused = signal(false);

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
            when={refused() || props.frosted}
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
