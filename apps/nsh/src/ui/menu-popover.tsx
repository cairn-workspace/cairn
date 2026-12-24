import { type JSX, signal, View } from "nsh";
import { appZoom } from "../store/app-store";
import { Icon } from "./icons";
import { KeyCaps } from "./key-cap";
import { OptionRow } from "./option-row";
import { NativePopover, type PopoverTrigger } from "./primitives";
import { MENU_ROW, OPTION_ROW } from "./surface-tokens";

export interface MenuEntry {
  id: string;
  label: string;
  icon?: string;
  keys?: readonly string[];
  checked?: boolean;
  after?: "divider";
  onSelect: () => void;
}

const PADDING = 8;

const menuCorners = (first: boolean, last: boolean) => ({
  ...(first ? { borderTopLeftRadius: MENU_ROW.endRadiusPx, borderTopRightRadius: MENU_ROW.endRadiusPx } : {}),
  ...(last ? { borderBottomLeftRadius: MENU_ROW.endRadiusPx, borderBottomRightRadius: MENU_ROW.endRadiusPx } : {}),
});

export function MenuPopover(props: {
  testID: string;
  width: number;
  placement: "top" | "bottom";
  align?: "start" | "end";
  items: () => readonly (MenuEntry | false)[];
  trigger: (t: PopoverTrigger) => JSX.Element;
}) {
  const open = signal(false);
  const highlighted = signal<string | null>(null);
  const entries = () => props.items().filter((item) => item !== false);
  const height = () =>
    entries().reduce((sum, item) => sum + MENU_ROW.heightPx + (item.after ? MENU_ROW.dividerPx : 0), PADDING);
  return (
    <NativePopover
      testID={props.testID}
      zoom={appZoom()}
      open={open()}
      onOpenChange={(next) => {
        open.set(next);
        highlighted.set(null);
      }}
      width={props.width}
      estimatedHeight={height()}
      placement={props.placement}
      align={props.align ?? "start"}
      offset={8}
      trigger={props.trigger}
    >
      <View class="p-1" onMouseLeave={() => highlighted.set(null)}>
        <Each of={entries()} key={(item) => item.id}>
          {(item, index) => (
            <>
              <OptionRow
                testID={`${props.testID}-${item().id}`}
                icon={<If when={item().icon}>{(name) => <Icon name={name()} size={OPTION_ROW.iconPx} tone="fg" />}</If>}
                label={item().label}
                shape={MENU_ROW.shape}
                corners={menuCorners(index() === 0, index() === entries().length - 1)}
                selected={highlighted() === item().id}
                onMouseMove={() => highlighted.set(item().id)}
                onPress={() => {
                  open.set(false);
                  item().onSelect();
                }}
                trailing={
                  <If
                    when={item().keys}
                    else={
                      <If when={item().checked}>
                        <Icon name="check" size={OPTION_ROW.iconPx} tone="fg" />
                      </If>
                    }
                  >
                    {(keys) => <KeyCaps keys={keys()} />}
                  </If>
                }
              />
              <If when={item().after}>
                <View class={MENU_ROW.divider} />
              </If>
            </>
          )}
        </Each>
      </View>
    </NativePopover>
  );
}
