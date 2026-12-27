import type { Bounds, JSX, Point, ViewRef, ViewStyle } from "nsh";
import { Button } from "nsh/base";
import { phoneMenu, type PopupItems, popupMenu } from "../lib/popup-menu";
import { isPhone } from "../lib/phone";
import { TooltipZoom } from "./native-tooltip";

const MENU_ROW_HEIGHT = 24;
const MENU_SEPARATOR_HEIGHT = 11;
const MENU_VERTICAL_PADDING = 10;

function menuHeight(items: PopupItems): number {
  let height = MENU_VERTICAL_PADDING;
  for (const item of items) {
    if (!item) continue;
    height += "type" in item && item.type === "separator" ? MENU_SEPARATOR_HEIGHT : MENU_ROW_HEIGHT;
  }
  return height;
}

export function menuPoint(button: Bounds, items: PopupItems, options: { zoom: number; above?: boolean }): Point {
  const { zoom } = options;
  const top = button.origin.y * zoom;
  return {
    x: button.origin.x * zoom,
    y: options.above ? Math.max(0, top - menuHeight(items) - 6) : top + button.size.height * zoom + 4,
  };
}

export function menuOpener(above?: () => boolean | undefined) {
  const zoom = TooltipZoom();
  let view: ViewRef | undefined;
  return {
    ref: (r: ViewRef) => {
      view = r;
    },
    open: async (items: PopupItems) => {
      if (isPhone) {
        phoneMenu.set(items);
        return;
      }
      const box = await view?.measure();
      if (!box) return;
      const button = { origin: box.pagePosition, size: box.bounds.size };
      popupMenu(items, menuPoint(button, items, { zoom: zoom(), above: above?.() }));
    },
  };
}

export function MenuButton(props: {
  testID?: string;
  accessibilityLabel?: string;
  class?: string;
  items: () => PopupItems;
  above?: boolean;
  disabled?: boolean;
  style?: ViewStyle;
  children?: JSX.Element;
}) {
  const menu = menuOpener(() => props.above);
  return (
    <Button
      testID={props.testID}
      ref={menu.ref}
      disabled={props.disabled}
      accessibilityLabel={props.accessibilityLabel}
      style={props.style}
      onPress={() => void menu.open(props.items())}
      class={props.class}
    >
      {props.children}
    </Button>
  );
}
