import { mount, signal, View } from "nsh";
import { Button } from "nsh/base";
import { FloatingSurface, FloatingWindow } from "../src/ui/floating-primitives";
import { SearchField } from "../src/ui/search-field";

const query = signal("");
const windowOpen = signal(false);
const field = (testID: string) => <SearchField testID={testID} value={query()} placeholder={testID} onChange={(v) => query.set(v)} />;

mount(() => (
  <View class="w-[400px] gap-4">
    {field("on-page")}
    <FloatingSurface preset="popover">
      {field("in-popover")}
      <Button testID="open-window" class="h-6 w-20" onPress={() => windowOpen.set(true)} />
      <FloatingWindow corner={20} id="own-window" open={windowOpen()} width={200} height={60}>
        {field("in-own-window")}
      </FloatingWindow>
    </FloatingSurface>
    <FloatingSurface preset="card">{field("in-card")}</FloatingSurface>
  </View>
));
