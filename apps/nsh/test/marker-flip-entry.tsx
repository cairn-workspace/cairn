import { mount, signal, View } from "nsh";
import { Button } from "nsh/base";
import { MarkerText } from "../src/ui/marker-text";

const on = signal(false);

mount(() => (
  <View class="w-[520px] gap-4 bg-background p-6">
    <MarkerText
      runs={[
        { text: "结论在这里。", marked: false },
        { text: "要不要同时修掉？", marked: true },
      ]}
      on={on()}
      class="text-[15px] leading-6 text-foreground"
    />
    <View class="flex-row gap-2">
      <Button testID="flip-marker-on" onPress={() => on.set(true)}>
        翻开高亮
      </Button>
      <Button testID="flip-marker-off" onPress={() => on.set(false)}>
        关闭高亮
      </Button>
    </View>
  </View>
));
