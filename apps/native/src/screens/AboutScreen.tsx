import { Text, View } from 'nsh';
import { copyFor, updateLine } from '../shell/copy.js';
import { lang, updateView } from '../shell/state.js';
import { NSH_VERSION, shellVersion } from '../shell/version.js';
import { color } from '../theme/theme.js';

export function AboutScreen() {
  return (
    <View
      testID="screen-about"
      style={{ flex: 1, padding: 24, gap: 8, backgroundColor: color('canvas') }}
    >
      <Text style={{ fontSize: 18, fontWeight: '600', color: color('ink') }}>Cairn</Text>
      <Text
        testID="about-version"
        style={{ fontSize: 13, color: color('ink2') }}
      >{`${shellVersion()} · NSH ${NSH_VERSION}`}</Text>
      <Text testID="about-update" style={{ fontSize: 13, color: color('ink2') }}>
        {updateLine(updateView(), copyFor(lang()))}
      </Text>
    </View>
  );
}
