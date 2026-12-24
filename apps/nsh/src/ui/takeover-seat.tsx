import { Canvas, type CanvasRenderingContext2D, Path2D, Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../i18n";
import { type Frame, SEAT, seatInk, type TakeoverPalette } from "../lib/takeover-motion";

const SEAT_ICONS = {
  cairn: {
    path: new Path2D("M13 52C16 23 38 9 48 23C58 37 28 53 33 71C38 89 66 93 84 60M16 77C26 62 52 25 74 23C96 21 82 50 57 61"),
    size: 100,
    line: 10.5,
  },
  owner: {
    path: new Path2D("M10.5 4.25a2.5 2.5 0 1 1-5 0 2.5 2.5 0 0 1 5 0ZM8 9.25c-2.245 0-4.318 1.055-5.134 3.046-.419 1.022.529 1.954 1.633 1.954h7.002c1.104 0 2.052-.932 1.633-1.954C12.318 10.305 10.245 9.25 8 9.25Z"),
    size: 16,
    line: 1.5,
  },
} as const;

export function TakeoverSeatButton(props: {
  testID: string;
  who: keyof typeof SEAT_ICONS;
  label: string;
  chosen: boolean;
  color: string;
  onPress: () => void;
}) {
  const draw = (cx: CanvasRenderingContext2D, room: { width: number }) => {
    const { path, size, line } = SEAT_ICONS[props.who];
    cx.scale(room.width / size, room.width / size);
    cx.lineCap = "round";
    cx.lineJoin = "round";
    cx.lineWidth = line;
    cx.strokeStyle = props.color;
    cx.stroke(path);
  };
  return (
    <Button
      testID={props.testID}
      role="radio"
      accessibilityLabel={props.who === "owner" ? t("takeover.seat.ownerLabel") : t("takeover.seat.cairnLabel")}
      accessibilityState={{ checked: props.chosen }}
      onPress={props.onPress}
      class="h-full flex-1 flex-row items-center justify-center gap-1.5 rounded-full"
    >
      <Canvas style={{ width: 15, height: 15 }} draw={draw} />
      <Text class="text-[13px] font-medium" style={{ color: props.color }}>
        {props.label}
      </Text>
    </Button>
  );
}

export function TakeoverSwitch(props: {
  testIDPrefix: string;
  seat: Frame;
  lift?: number;
  moved: number;
  controlling: boolean;
  palette: TakeoverPalette;
  onSelect: (control: boolean) => void;
}) {
  return (
    <View
      testID={`${props.testIDPrefix}-switch`}
      role="radiogroup"
      accessibilityLabel={t("takeover.groupLabel")}
      class="flex-row p-1"
      style={{
        position: "absolute",
        left: props.seat.x,
        top: props.seat.y - (props.lift ?? 0),
        width: SEAT.width,
        height: SEAT.height,
      }}
    >
      <TakeoverSeatButton
        testID={`${props.testIDPrefix}-seat-cairn`}
        who="cairn"
        label={t("takeover.seat.cairn")}
        chosen={!props.controlling}
        color={seatInk(props.moved, "cairn", props.palette)}
        onPress={() => props.onSelect(false)}
      />
      <TakeoverSeatButton
        testID={`${props.testIDPrefix}-seat-owner`}
        who="owner"
        label={t("takeover.seat.owner")}
        chosen={props.controlling}
        color={seatInk(props.moved, "owner", props.palette)}
        onPress={() => props.onSelect(true)}
      />
    </View>
  );
}

export function TakeoverHint(props: { testID: string; top: number; controlling: boolean }) {
  return (
    <View class="absolute left-0 right-0 items-center px-4" style={{ top: props.top, pointerEvents: "none" }}>
      <Text testID={props.testID} class="text-[12.5px] text-muted-foreground" style={{ numberOfLines: 1 }}>
        {props.controlling ? t("takeover.hint.controlling") : t("takeover.hint.idle")}
      </Text>
    </View>
  );
}
