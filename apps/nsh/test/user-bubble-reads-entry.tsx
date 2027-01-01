import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { UserBubble } from "../src/features/conversation/MessageAttachments";

const PICTURES = Array.from({ length: 8 }, (_, i) => `![picture ${i}](attachment:team/picture${i}.png)`).join("\n");
const TEXT = `Look at these.\n${PICTURES}`;
let reads = 0;
const shown = signal(0);
const text = () => {
  reads += 1;
  return TEXT;
};

mount(() => (
  <View class="w-[600px]">
    <UserBubble text={text()} />
    <Button testID="count" onPress={() => shown.set(reads)}><Text>count</Text></Button>
    <Text testID="reads">{String(shown())}</Text>
  </View>
));
