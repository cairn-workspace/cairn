import { Text, View } from 'nsh';
import { color, radii } from './theme.js';

export function Button(props: {
  label: string;
  onPress: () => void;
  testID?: string;
  primary?: boolean;
  disabled?: boolean;
}) {
  return (
    <View
      testID={props.testID}
      role="button"
      onPress={props.disabled === true ? undefined : props.onPress}
      style={{
        height: 28,
        paddingHorizontal: 12,
        borderRadius: radii.control,
        borderWidth: props.primary === true ? 0 : 1,
        borderColor: color('line'),
        backgroundColor: props.primary === true ? color('primary') : color('card'),
        justifyContent: 'center',
        opacity: props.disabled === true ? 0.5 : 1,
      }}
    >
      <Text
        style={{ fontSize: 13, color: props.primary === true ? color('onPrimary') : color('ink') }}
      >
        {props.label}
      </Text>
    </View>
  );
}

export function Card(props: { children?: unknown; testID?: string }) {
  return (
    <View
      testID={props.testID}
      style={{ borderRadius: radii.card, backgroundColor: color('group'), padding: 14, gap: 8 }}
    >
      {props.children as never}
    </View>
  );
}
