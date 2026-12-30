import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { NativePressButton, PopoverWindow } from "../src/ui/floating-primitives";

function Harness() {
  const open = signal(false);
  const picks = signal(0);
  return (
    <View class="flex-1 p-8 items-start justify-start">
      <PopoverWindow
        testID="reopen-popover"
        open={open()}
        onOpenChange={(next) => open.set(next)}
        zoom={1}
        width={220}
        fixedHeight={120}
        placement="bottom"
        align="start"
        offset={8}
        trigger={({ measure, toggle, warmAnchor }) => (
          <NativePressButton
            testID="reopen-trigger"
            active={open()}
            onHover={warmAnchor}
            onPressDown={toggle}
            class="h-8 px-3 rounded-full"
          >
            {measure}
            <Text>{`Picks: ${picks()}`}</Text>
          </NativePressButton>
        )}
      >
        <View class="p-3">
          <Button
            testID="reopen-item"
            onPress={() => {
              picks.set(picks() + 1);
              open.set(false);
            }}
          >
            <Text>Choose item</Text>
          </Button>
        </View>
      </PopoverWindow>
    </View>
  );
}

mount(() => <Harness />);
