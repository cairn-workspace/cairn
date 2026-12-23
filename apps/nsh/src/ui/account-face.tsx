import { Image, signal, Text, View } from "nsh";

export function AccountFace(props: { name: string; picture?: string | null; size: number }) {
  const broken = signal<string | null>(null);
  const picture = () => (props.picture && props.picture !== broken() ? props.picture : null);
  return (
    <View
      class="shrink-0 items-center justify-center overflow-hidden rounded-full border-[0.5px] border-hairline bg-muted"
      style={{ width: props.size, height: props.size }}
    >
      <If when={picture()}>
        {(src) => (
          <Image
            testID="account-picture"
            src={src()}
            onError={() => broken.set(src())}
            style={{ width: props.size, height: props.size }}
          />
        )}
      </If>
      <If when={!picture()}>
        <Text class="font-semibold text-foreground" style={{ fontSize: Math.round(props.size / 2.4) }}>
          {(Array.from(props.name.trim())[0] ?? "C").toUpperCase()}
        </Text>
      </If>
    </View>
  );
}
