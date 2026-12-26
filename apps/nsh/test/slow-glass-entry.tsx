import { mount, Text, View } from "nsh";
import { NativePopover, PopoverRoot } from "../src/ui/anchored-popover";
import { judgeGlass } from "../src/ui/glass-fill";

judgeGlass([310, 290, 300]);

mount(() => (
  <PopoverRoot>
    <NativePopover testID="menu" open zoom={1} onOpenChange={() => {}} width={200} fixedHeight={100} placement="bottom" align="start" offset={8} trigger={({ measure }) => <View style={{ width: 40, height: 20 }}>{measure}</View>}>
      <Text>row</Text>
    </NativePopover>
  </PopoverRoot>
));
