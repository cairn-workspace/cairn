import { mount, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { AppScroll } from "../src/ui/app-scroll";

const height = signal(100);

mount(() => (
  <View class="w-[300px]">
    <Button testID="taller" onPress={() => height.set(180)}><Text>taller</Text></Button>
    <AppScroll testID="list" style={{ height: height() }}>
      <View style={{ height: 400 }} />
    </AppScroll>
  </View>
));
