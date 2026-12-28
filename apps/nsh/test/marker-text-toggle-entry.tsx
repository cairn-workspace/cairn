import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { MarkerText } from "../src/ui/marker-text";

const RUNS = [
  { text: "先看结果。", marked: false },
  { text: "要不要合并？", marked: true },
];

function MarkerTextToggleEntry() {
  const active = signal(false);
  return (
    <View style={{ padding: 24, gap: 12 }}>
      <MarkerText runs={RUNS} on={active()} class="text-[15px]" />
      <Button testID="toggle-marker" onPress={() => active.update((v) => !v)}>
        <Text>toggle</Text>
      </Button>
    </View>
  );
}

mount(() => <MarkerTextToggleEntry />);
