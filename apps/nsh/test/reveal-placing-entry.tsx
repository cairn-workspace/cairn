import { mount, signal, Text, View, type ViewRef } from "nsh";
import { Button } from "nsh/base";
import { Reveal } from "../src/ui/reveal";

const placed = signal(false);
const open = signal(false);
const asked = signal(0);

/** Counts the layout animations that views ask for. */
function watch(ref: ViewRef | null) {
  if (!ref) return;
  const proto = Object.getPrototypeOf(ref) as { animateLayout: (...args: unknown[]) => void };
  const real = proto.animateLayout;
  proto.animateLayout = function (this: unknown, ...args: unknown[]) {
    asked.update((n) => n + 1);
    real.apply(this, args);
  };
}

mount(() => (
  <View class="flex-1">
    <View ref={watch} />
    <Text testID="asked">{asked()}</Text>
    <Button testID="place" onPress={() => placed.set(true)}><Text>place</Text></Button>
    <Button testID="open" onPress={() => open.set(true)}><Text>open</Text></Button>
    <If when={placed()}>
      <Reveal testID="reveal" open={open()}>
        <View style={{ height: 40 }} />
      </Reveal>
    </If>
  </View>
));
