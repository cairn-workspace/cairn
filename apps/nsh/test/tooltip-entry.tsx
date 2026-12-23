import { mount, View, Text } from "nsh";
import { NativeTooltip } from "../src/ui/native-tooltip";

mount(() => (
  <View class="p-20 gap-10">
    <NativeTooltip testID="tip-short" delay={0} text="复制">
      <Text testID="short">短</Text>
    </NativeTooltip>
    <NativeTooltip testID="tip-long" delay={0} text="服务器没有收下这个文件：存储空间不足，请先在执行机上清理空间，然后点这个文件重新上传。">
      <Text testID="long">长</Text>
    </NativeTooltip>
  </View>
));
