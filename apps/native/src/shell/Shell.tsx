import { Text, View } from 'nsh';
import { currentWindow } from 'nsh/desktop';
import { Outlet } from '../screens/Outlet.js';
import { slotFor } from '../slots.js';
import { color } from '../theme/theme.js';
import { Button } from '../theme/ui.js';
import { webRef } from '../webhost/ref.js';
import { hostName, webViewMounted } from './state.js';

export function TitleStrip() {
  const win = currentWindow();
  return (
    <View
      testID="title-strip"
      desktop={{ windowDrag: true }}
      style={{
        backgroundColor: color('canvas'),
        height: win.titleBar().height,
        flexDirection: 'row',
        alignItems: 'center',
        paddingLeft: win.titleBar().left + 8,
        paddingRight: 12,
        gap: 8,
      }}
    >
      <If when={webViewMounted()}>
        <View desktop={{ windowDrag: false }} style={{ flexDirection: 'row', gap: 4 }}>
          <Button testID="nav-back" label="‹" onPress={() => webRef()?.goBack()} />
          <Button testID="nav-forward" label="›" onPress={() => webRef()?.goForward()} />
        </View>
      </If>
      <Text style={{ flex: 1, fontSize: 13, color: color('ink2') }}>{hostName() ?? 'Cairn'}</Text>
    </View>
  );
}

export function Shell() {
  const Sidebar = slotFor('sidebar');
  return (
    <View testID="shell" style={{ flex: 1, flexDirection: 'row', backgroundColor: 'transparent' }}>
      {Sidebar === null ? null : <Sidebar />}
      <View style={{ flex: 1 }}>
        <TitleStrip />
        <Outlet />
      </View>
    </View>
  );
}
