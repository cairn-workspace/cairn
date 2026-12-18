import { computed, View } from 'nsh';
import { isNativeRoute, matchNativeRoute } from '../core/routes.js';
import { hostOrigin, route } from '../shell/state.js';
import { WebHost } from '../webhost/WebHost.js';

const showWeb = computed(() => hostOrigin() !== null && !isNativeRoute(route()));
const nativePattern = computed(() => matchNativeRoute(route())?.pattern ?? '');

export function Outlet() {
  return (
    <View style={{ flex: 1 }}>
      <If when={showWeb()} else={<NativeScreen />}>
        <WebHost />
      </If>
    </View>
  );
}

function NativeScreen() {
  return (
    <View style={{ flex: 1 }}>
      <Each of={[nativePattern()]} key={(p: string) => p}>
        {(pattern) => matchNativeRoute(pattern())?.render?.() ?? <View />}
      </Each>
    </View>
  );
}
