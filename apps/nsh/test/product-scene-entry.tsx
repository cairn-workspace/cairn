import { mount, View } from "nsh";
import { Button } from "nsh/base";
import { ProductScene, scenePaused } from "../src/features/shell/ProductScene";
import { resolveLocale, setLocale } from "../src/i18n";

export function showProductScene(locale: string) {
  setLocale(resolveLocale(locale));
  mount(() => (
    <View class="flex-1">
      <ProductScene />
      <Button testID="scene-pause" accessibilityLabel="pause" onPress={() => scenePaused.update((paused) => !paused)} class="absolute left-0 top-0 h-2 w-2" />
    </View>
  ));
}
