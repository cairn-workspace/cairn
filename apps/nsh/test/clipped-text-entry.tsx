import { mount, View } from "nsh";
import { ClippedText } from "../src/ui/clipped-text";

mount(() => {
  return (
    <View style={{ width: 120 }} class="gap-4 p-2">
      <ClippedText testID="clipped-short" class="text-[13px]" text="a@b.co" />
      <ClippedText testID="clipped-long" class="text-[13px]" text="someone.with.a.long.name@example.com" />
    </View>
  );
});
