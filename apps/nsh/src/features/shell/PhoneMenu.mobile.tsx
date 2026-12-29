import { effect, signal, Text, untracked, View } from "nsh";
import { t } from "../../i18n";
import { Button } from "nsh/base";
import type { MenuItem } from "nsh/desktop";
import { phoneMenu, type PopupItems } from "../../lib/popup-menu";
import { Icon } from "../../ui/icons";
import { PhoneSheet } from "../../ui/phone-sheet";

type Line = Exclude<MenuItem, { type: "separator" }>;

const isSeparator = (item: MenuItem): item is { type: "separator" } => "type" in item && item.type === "separator";

export function PhoneMenu() {
  const inside = signal<PopupItems | null>(null);
  effect(() => {
    if (!phoneMenu() && untracked(inside) !== null) {
      queueMicrotask(() => {
        if (!untracked(phoneMenu)) inside.set(null);
      });
    }
  });
  const close = () => phoneMenu.set(null);
  const items = () => (inside() ?? phoneMenu() ?? []).filter((item): item is MenuItem => Boolean(item));
  const choose = (line: Line) => {
    if (line.submenu) return inside.set(line.submenu);
    close();
    line.onSelect?.();
  };
  return (
    <PhoneSheet testID="phone-menu" label={t("phone.menu")} open={phoneMenu() !== null} onClose={close}>
      <View class="px-3 pb-2">
        <Each of={items()}>
          {(item) => {
            const line = () => item() as Line;
            return (
              <>
                <If when={isSeparator(item())}>
                  <View class="mx-3 my-1.5 h-[0.5px] bg-foreground/[0.12]" />
                </If>
                <If when={!isSeparator(item())}>
                  <Button
                    disabled={line().disabled}
                    selected={line().checked}
                    onPress={() => choose(line())}
                    class={`min-h-[48px] flex-row items-center gap-3 rounded-[12px] px-3 active:bg-foreground/[0.08] ${line().disabled ? "opacity-40" : ""}`}
                  >
                    <Text class={`min-w-0 flex-1 text-[15px] ${line().destructive ? "text-status-error" : "text-foreground"}`} style={{ numberOfLines: 1 }}>{line().label}</Text>
                    <If when={line().checked}>
                      <Icon name="check" size={16} tone="fg" />
                    </If>
                    <If when={line().submenu}>
                      <Icon name="chevron-right" size={16} tone="muted" />
                    </If>
                  </Button>
                </If>
              </>
            );
          }}
        </Each>
      </View>
    </PhoneSheet>
  );
}
