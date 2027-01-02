import { context, createMotion, type JSX, reduceMotion, signal, Text, type TextStyle, token, View } from "nsh";
import { sanitizeMarks, withoutMarks } from "../../../../../packages/shared/src/protocol/reply-mark";
import { t } from "../../i18n";
import { Button, Checkbox, Input } from "nsh/base";
import { parseAttachmentTokenLines } from "../../../../../packages/shared/src/protocol/attachment-token";
import { type Attachment, attachmentOf, localImage } from "../../lib/message-attachments";
import { type InlineUiBundle, tableOf, type UiItem, type UiView } from "../../lib/reply-ui/element";
import { diffWords, wordDiff } from "../../lib/reply-ui/word-diff";
import { APPEAR_MS, Appear } from "../../ui/appear";
import { FIELD_FOCUS } from "../../ui/fields";
import { Icon } from "../../ui/icons";
import { GLYPHS } from "../../ui/glyph-registry";
import { SegmentedControl } from "../../ui/option-row";
import { ToggleSwitch } from "../../ui/settings-parts";
import { MarkdownBody } from "../../ui/markdown";
import { FILL, HOVER_FADE, READING } from "../../ui/surface-tokens";
import { TABULAR_STYLE, TYPE } from "../../ui/typography-tokens";
import { ValueSlider } from "../../ui/value-slider";
import { ShimmerText } from "../../ui/loading";
import { markdownDocumentOf } from "./ConversationFind";
import { InlineUiPart, REPLY_UI_TONE_FILLS, REPLY_UI_TONES, replyUiToneOf } from "./InlineReplyUi";
import { BarChart, LineChart, Ranges, ReplyDrawing } from "./ReplyCharts";
import { AttachmentImage } from "./MessageAttachments";

type Part = (props: { view: UiView }) => JSX.Element;

const LINE = "border-foreground/[0.12]";
const PILL = "h-9 flex-row items-center justify-center gap-2 rounded-full px-4";
const PILL_SM = "h-7 flex-row items-center justify-center gap-1.5 rounded-full px-2.5";
const PILL_IDLE = `border ${LINE} ${FILL.idle} active:bg-foreground/[0.14]`;
const PILL_GHOST = `${FILL.idle} active:bg-foreground/[0.12]`;
const PILL_FULL = `${HOVER_FADE} bg-primary hover:bg-primary/90 active:bg-primary/75`;

const TONES = REPLY_UI_TONES;
const TONE_FILLS = REPLY_UI_TONE_FILLS;
const toneOf = replyUiToneOf;

function Words(props: { text: string; inlineUi?: InlineUiBundle; class?: string; style?: TextStyle }) {
  const safeText = () => sanitizeMarks(props.text);
  const doc = () => (props.inlineUi ? markdownDocumentOf(safeText(), undefined, props.inlineUi, props.inlineUi.scope) : undefined);
  return (
    <MarkdownBody
      document={doc()}
      markdown={doc() ? undefined : safeText()}
      styles={{ highlight: { backgroundColor: token("marker") } }}
      renderCustom={
        props.inlineUi
          ? (node) =>
              node.name === "inline-ui" ? (
                <InlineUiPart node={node.data as import("../../lib/reply-ui/parse").UiElement} scope={props.inlineUi!.scope} />
              ) : null
          : undefined
      }
      class={`${READING} text-foreground ${props.class ?? ""}`}
      style={props.style}
    />
  );
}

function Items(props: { items: UiItem[]; inRow?: boolean }) {
  return (
    <Each of={props.items} key={(item) => item.key}>
      {(item) => (
        <If
          when={item().kind === "element" ? (item() as Extract<UiItem, { kind: "element" }>).element : null}
          else={
            (() => {
              const textItem = () => item() as Extract<UiItem, { kind: "text" }>;
              const richRow = () => Boolean(textItem().inlineUi) || /<[a-z]/i.test(textItem().text ?? "");
              return (
                <If when={!props.inRow || richRow()} else={<Text class={`shrink ${READING} text-foreground`}>{textItem().text ?? ""}</Text>}>
                  <Words text={textItem().text ?? ""} inlineUi={textItem().inlineUi} class={props.inRow ? "shrink" : undefined} />
                </If>
              );
            })()
          }
        >
          {(view) => (
            <If when={view().arriving && !props.inRow} else={<UiPart view={view()} />}>
              <Appear fresh><UiPart view={view()} /></Appear>
            </If>
          )}
        </If>
      )}
    </Each>
  );
}

const GAPS: Record<string, number> = { none: 0, small: 6, large: 20 };
const gapOf = (view: UiView, fallback: number) => GAPS[view.words("gap")] ?? view.number("gap", fallback);

const Stack: Part = (props) => (
  <View class="w-full" style={{ gap: gapOf(props.view, 10) }}>
    <Items items={props.view.items()} />
  </View>
);

const Card: Part = (props) => (
  <View testID="reply-card" class="w-full" style={{ gap: gapOf(props.view, 14) }}>
    <If when={props.view.words("title")}>
      <Text class={`font-semibold text-foreground ${TYPE.sheetTitle}`}>{props.view.words("title")}</Text>
    </If>
    <Items items={props.view.items()} />
  </View>
);

const Columns: Part = (props) => (
  <View class="w-full flex-row flex-wrap items-stretch" style={{ gap: gapOf(props.view, 10) }}>
    <Each of={props.view.items()} key={(item) => item.key}>
      {(item) => (
        <View class="flex-row" style={{ flexGrow: 1, flexShrink: 1, flexBasis: 0, minWidth: 140 }}>
          <Items items={[item()]} />
        </View>
      )}
    </Each>
  </View>
);

const Row: Part = (props) => {
  const justify = () => ({ between: "justify-between", center: "justify-center", end: "justify-end" })[props.view.words("justify")] ?? "";
  return (
    <View class={`w-full flex-row flex-wrap items-center ${justify()}`} style={{ gap: gapOf(props.view, 10) }}>
      <Items items={props.view.items()} inRow />
    </View>
  );
};

const Divider: Part = () => <View class="h-px w-full bg-foreground/[0.1]" />;

const Title: Part = (props) => (
  <Text class={`text-foreground ${props.view.words("size") === "large" ? TYPE.headingLarge : TYPE.heading}`}>{withoutMarks(props.view.text())}</Text>
);

const alignOf = (view: UiView) => ({ center: "text-center", right: "text-right", end: "text-right" })[view.words("align")] ?? "";

const PlainText: Part = (props) => {
  const quiet = () => props.view.flag("muted") || props.view.node.name === "small";
  const textClass = () =>
    `${quiet() ? "text-[14px] leading-[20px] text-muted-foreground" : `${READING} ${TONES[toneOf(props.view)] ?? "text-foreground"}`} ${props.view.flag("strong") ? "font-semibold" : ""} ${alignOf(props.view)}`;
  const items = () => props.view.items();
  return (
    <If
      when={items().some((item) => item.kind === "text" && item.inlineUi) || items().some((item) => item.kind === "element")}
      else={<MarkdownBody markdown={sanitizeMarks(props.view.text())} styles={{ highlight: { backgroundColor: token("marker") } }} class={textClass()} />}
    >
      <View class="w-full" style={{ gap: 6 }}>
        <Each of={items()} key={(item) => item.key}>
          {(item) => (
            <If
              when={item().kind === "element" ? (item() as Extract<UiItem, { kind: "element" }>).element : null}
              else={
                <Words
                  text={(item() as Extract<UiItem, { kind: "text" }>).text}
                  inlineUi={(item() as Extract<UiItem, { kind: "text" }>).inlineUi}
                  class={textClass()}
                />
              }
            >
              {(view) => <UiPart view={view()} />}
            </If>
          )}
        </Each>
      </View>
    </If>
  );
};

const Badge: Part = (props) => (
  <View class={`h-6 flex-row items-center self-start rounded-full px-2.5 ${TONE_FILLS[toneOf(props.view)] ?? "bg-foreground/[0.07]"}`}>
    <Text class={`text-[13px] font-medium ${TONES[toneOf(props.view)] ?? "text-foreground"}`}>{props.view.text() || props.view.words("label")}</Text>
  </View>
);

const Stat: Part = (props) => {
  const large = () => props.view.words("size") === "large";
  const side = () => ({ right: "items-end", end: "items-end", center: "items-center" })[props.view.words("align")] ?? "items-start";
  return (
    <View testID="reply-stat" class={`min-w-0 shrink gap-0.5 ${side()}`}>
      <Text class="text-[13px] leading-[18px] text-muted-foreground">{props.view.words("label")}</Text>
      <Text class={`text-foreground ${large() ? TYPE.metricLarge : TYPE.metricMedium}`} style={TABULAR_STYLE}>
        {props.view.words("value") || props.view.text()}
      </Text>
      <If when={props.view.words("detail")}>
        <Text class={`text-[13px] leading-[18px] ${TONES[toneOf(props.view)] ?? "text-muted-foreground"}`}>{props.view.words("detail")}</Text>
      </If>
    </View>
  );
};

const PressButton: Part = (props) => {
  const variant = () => props.view.words("variant");
  const full = () => variant() === "primary";
  const ghost = () => variant() === "ghost";
  const small = () => props.view.words("size") === "small";
  const icon = () => {
    const raw = props.view.words("icon");
    return raw && Object.hasOwn(GLYPHS, raw) ? raw : "";
  };
  const label = () => props.view.text() || props.view.words("label");
  return (
    <Button
      testID={`reply-button-${label()}`}
      accessibilityLabel={label()}
      disabled={props.view.flag("disabled")}
      onPress={() => {
        if (props.view.has("onClick")) props.view.call("onClick");
        else if (props.view.has("onPress")) props.view.call("onPress");
      }}
      class={`${small() ? PILL_SM : PILL} ${props.view.flag("wide") ? "w-full" : "self-start"} ${full() ? PILL_FULL : ghost() ? PILL_GHOST : PILL_IDLE} disabled:opacity-40`}
    >
      <If when={icon()}>
        <Icon name={icon()} size={small() ? 12 : 15} tone={full() ? "primary-fg" : ghost() ? "muted" : "fg"} />
      </If>
      <If when={label()}>
        <Text class={`${small() ? "text-[12px]" : "text-[14px]"} font-medium ${full() ? "text-primary-foreground" : ghost() ? "text-muted-foreground" : "text-foreground"}`}>{label()}</Text>
      </If>
    </Button>
  );
};

function owned<T>(view: () => UiView, name: string, read: (value: unknown) => T) {
  const own = signal<unknown>(undefined);
  return {
    value: () => {
      const given = view().attr(name);
      return read(given === undefined || (own() !== undefined && !view().has("onChange")) ? own() : given);
    },
    change: (next: unknown) => {
      if (view().has("onChange")) view().call("onChange", next);
      else own.set(next);
    },
  };
}

const asNumber = (fallback: number) => (value: unknown) => (Number.isFinite(Number(value)) && value !== undefined && value !== null ? Number(value) : fallback);

const SliderPart: Part = (props) => {
  const min = () => props.view.number("min", 0);
  const max = () => props.view.number("max", 100);
  const cell = owned(() => props.view, "value", (value) => asNumber(min())(value));
  const ends = () => props.view.list("labels");
  return (
    <View class="w-full gap-2">
      <If when={props.view.words("label")}>
        <View class="flex-row items-baseline justify-between gap-3">
          <Text class="text-[14px] text-muted-foreground">{props.view.words("label")}</Text>
          <Text class="text-[15px] font-semibold text-foreground" style={{ fontVariant: ["tabular-nums"] }}>{props.view.format(cell.value())}</Text>
        </View>
      </If>
      <ValueSlider
        testID="reply-slider"
        label={props.view.words("label") || t("replyUi.sliderFallback")}
        value={cell.value()}
        min={min()}
        max={max()}
        step={props.view.number("step", 1)}
        said={props.view.format(cell.value())}
        disabled={props.view.flag("disabled")}
        onChange={cell.change}
      />
      <If when={ends().length > 0}>
        <View class="flex-row justify-between">
          <Each of={ends()} key="index">
            {(end) => <Text class="text-[13px] text-muted-foreground">{String(end())}</Text>}
          </Each>
        </View>
      </If>
    </View>
  );
};

function RoundButton(props: { testID: string; label: string; icon: string; disabled: boolean; onPress: () => void }) {
  return (
    <Button testID={props.testID} accessibilityLabel={props.label} disabled={props.disabled} onPress={props.onPress} class={`h-8 w-9 items-center justify-center rounded-full ${PILL_IDLE} disabled:opacity-40`}>
      <Icon name={props.icon} size={16} tone="fg" />
    </Button>
  );
}

const Counter: Part = (props) => {
  const min = () => props.view.number("min", 0);
  const max = () => props.view.number("max", 999);
  const step = () => props.view.number("step", 1);
  const cell = owned(() => props.view, "value", (value) => asNumber(min())(value));
  const move = (by: number) => cell.change(Math.max(min(), Math.min(max(), cell.value() + by)));
  return (
    <View class={`flex-row items-center gap-3 ${props.view.words("label") ? "w-full justify-between" : ""}`}>
      <If when={props.view.words("label")}>
        <Text class={`${READING} text-foreground`}>{props.view.words("label")}</Text>
      </If>
      <View class="flex-row items-center gap-2">
        <RoundButton testID="reply-counter-less" label={t("replyUi.decrease")} icon="minus" disabled={cell.value() <= min()} onPress={() => move(-step())} />
        <Text testID="reply-counter-value" class="min-w-[36px] text-center text-[15px] font-semibold text-foreground" style={{ fontVariant: ["tabular-nums"] }}>
          {props.view.format(cell.value())}
        </Text>
        <RoundButton testID="reply-counter-more" label={t("replyUi.increase")} icon="plus" disabled={cell.value() >= max()} onPress={() => move(step())} />
      </View>
    </View>
  );
};

interface Option {
  value: unknown;
  label: string;
}

const optionsOf = (view: UiView): Option[] =>
  view.list("options").map((one) =>
    typeof one === "object" && one !== null
      ? { value: (one as Option).value ?? (one as Option).label, label: String((one as Option).label ?? (one as Option).value) }
      : { value: one, label: String(one) },
  );

const Choice: Part = (props) => {
  const options = () => optionsOf(props.view);
  const cell = owned(() => props.view, "value", (value) => (value === undefined ? options()[0]?.value : value));
  const even = () => options().length <= 8 && options().every((option) => option.label.length <= 10);
  const selectedId = () => {
    const idx = options().findIndex((option) => option.value === cell.value());
    return idx >= 0 ? String(idx) : "0";
  };
  return (
    <If
      when={even()}
      else={
        <View class="w-full flex-row flex-wrap gap-1.5">
          <Each of={options()} key="index">
            {(option) => {
              const on = () => cell.value() === option().value;
              return (
                <Button
                  testID={`reply-choice-${option().label}`}
                  accessibilityLabel={option().label}
                  selected={on()}
                  onPress={() => cell.change(option().value)}
                  style={{ borderCurve: "continuous" }}
                  class={`h-9 items-center justify-center rounded-full px-4 ${on() ? FILL.selected : PILL_IDLE}`}
                >
                  <Text class={`text-[13px] ${on() ? "font-medium text-foreground" : "text-muted-foreground"}`} style={{ numberOfLines: 1 }}>{option().label}</Text>
                </Button>
              );
            }}
          </Each>
        </View>
      }
    >
      <SegmentedControl
        value={selectedId()}
        options={options().map((option, index) => ({
          id: String(index),
          label: option.label,
          testID: `reply-choice-${option.label}`,
          accessibilityLabel: option.label,
        }))}
        shape="pill"
        fullWidth
        onChange={(id) => {
          const picked = options()[Number(id)];
          if (picked) cell.change(picked.value);
        }}
      />
    </If>
  );
};

function TabRow(props: { labels: string[]; at: number; onPick: (index: number) => void }) {
  return (
    <SegmentedControl
      value={String(props.at)}
      options={props.labels.map((label, index) => ({
        id: String(index),
        label,
        testID: `reply-tab-${label}`,
        accessibilityLabel: label,
      }))}
      shape="pill"
      framed
      onChange={(id) => props.onPick(Number(id))}
    />
  );
}

const Tabs: Part = (props) => {
  const at = signal(0);
  const tabs = () => props.view.elements("Tab");
  const shown = () => tabs()[Math.min(at(), tabs().length - 1)];
  return (
    <View class="w-full gap-3">
      <TabRow labels={tabs().map((tab) => tab.words("label") || tab.words("title"))} at={at()} onPick={at.set} />
      <Each of={shown() ? [{ index: at(), view: shown()! }] : []} key={(one) => one.index}>
        {(one) => <Stack view={one().view} />}
      </Each>
    </View>
  );
};

const Steps: Part = (props) => {
  const at = signal(0);
  const steps = () => props.view.elements("Step");
  const now = () => Math.min(at(), Math.max(0, steps().length - 1));
  const last = () => now() >= steps().length - 1;
  return (
    <View testID="reply-steps" class="w-full gap-3">
      <Text class="text-[13px] text-muted-foreground" style={TABULAR_STYLE}>{t("replyUi.stepProgress", { current: now() + 1, total: steps().length })}</Text>
      <SegmentedControl
        value={String(now())}
        options={steps().map((_, index) => ({
          id: String(index),
          label: String(index + 1),
          testID: `reply-step-${index + 1}`,
          accessibilityLabel: t("replyUi.stepNumber", { step: index + 1 }),
          minWidth: 40,
        }))}
        shape="pill"
        framed
        onChange={(id) => at.set(Number(id))}
      />
      <Each of={steps()[now()] ? [{ index: now(), view: steps()[now()]! }] : []} key={(one) => one.index}>
        {(one) => (
          <View class="gap-2">
            <If when={one().view.words("title")}>
              <Text class={`${TYPE.heading} text-foreground`}>{one().view.words("title")}</Text>
            </If>
            <Stack view={one().view} />
          </View>
        )}
      </Each>
      <Button
        testID="reply-step-next"
        accessibilityLabel={last() ? t("replyUi.restart") : t("replyUi.nextStep")}
        onPress={() => at.set(last() ? 0 : now() + 1)}
        class={`${PILL} w-full ${PILL_IDLE}`}
      >
        <Text class="text-[14px] font-medium text-foreground">{last() ? t("replyUi.restart") : t("replyUi.nextStep")}</Text>
      </Button>
    </View>
  );
};

const CheckRow: Part = (props) => {
  const cell = owned(() => props.view, "checked", Boolean);
  const label = () => props.view.words("label") || props.view.text();
  return (
    <Checkbox
      testID={`reply-check-${label()}`}
      accessibilityLabel={label()}
      checked={cell.value()}
      onChange={() => cell.change(!cell.value())}
      class="w-full flex-row items-start gap-2 p-0"
      indicatorClass={`mt-[3.5px] h-4 w-4 shrink-0 items-center justify-center rounded-[4px] ${cell.value() ? "bg-primary" : `border border-foreground/25 ${FILL.idle}`}`}
      indicator={cell.value() ? <Icon name="check" size={12} tone="primary-fg" /> : undefined}
    >
      <Text class={`min-w-0 flex-1 ${READING} ${cell.value() ? "text-muted-foreground" : "text-foreground"}`} style={{ textDecorationLine: cell.value() ? "line-through" : "none" }}>{label()}</Text>
    </Checkbox>
  );
};

const SwitchRow: Part = (props) => {
  const cell = owned(() => props.view, "checked", Boolean);
  const label = () => props.view.words("label") || props.view.text();
  return (
    <View class="w-full flex-row items-center justify-between gap-3">
      <Text class={`min-w-0 flex-1 ${READING} text-foreground`}>{label()}</Text>
      <ToggleSwitch testID={`reply-switch-${label()}`} accessibilityLabel={label()} checked={cell.value()} onChange={cell.change} />
    </View>
  );
};

const InputPart: Part = (props) => {
  const cell = owned(() => props.view, "value", (value) => (value === undefined || value === null ? "" : String(value)));
  return (
    <View class="w-full gap-1.5">
      <If when={props.view.words("label")}>
        <Text class="text-[14px] text-muted-foreground">{props.view.words("label")}</Text>
      </If>
      <Input
        testID="reply-input"
        accessibilityLabel={props.view.words("label") || props.view.words("placeholder") || t("replyUi.inputFallback")}
        value={cell.value()}
        placeholder={props.view.words("placeholder")}
        onChange={(e) => cell.change(props.view.words("type") === "number" ? Number(e.value) : e.value)}
        class={`h-9 w-full rounded-[13px] border bg-field px-3 text-[15px] text-foreground ${LINE} ${FIELD_FOCUS}`}
      />
    </View>
  );
};

const TablePart: Part = (props) => {
  const table = () => tableOf(props.view);
  const weight = (index: number) => {
    const { columns, rows } = table();
    const longest = Math.max(columns[index]?.label.length ?? 0, ...rows.map((row) => (row[index] ?? "").length));
    return Math.max(4, Math.min(24, longest));
  };
  const Cell = (cell: { text: string; index: number; head?: boolean }) => (
    <View class="min-w-0 py-2.5" style={{ flexGrow: weight(cell.index), flexShrink: 1, flexBasis: 0 }}>
      <Text
        class={`text-[14px] leading-[20px] text-foreground ${cell.head || cell.index === 0 ? "font-semibold" : ""} ${table().columns[cell.index]?.right ? "text-right" : ""}`}
        style={{ fontVariant: ["tabular-nums"] }}
      >
        {cell.text}
      </Text>
    </View>
  );
  return (
    <View testID="reply-table" class="w-full overflow-hidden rounded-[14px] border-[0.5px] border-foreground/[0.12]">
      <View class="flex-row gap-3 border-b border-foreground/[0.18] px-3.5">
        <Each of={table().columns} key="index">{(column, index) => <Cell text={column().label} index={index()} head />}</Each>
      </View>
      <Each of={table().rows} key="index">
        {(row, rowIndex) => (
          <View class={`flex-row gap-3 px-3.5 ${rowIndex() < table().rows.length - 1 ? `border-b-[0.5px] ${LINE}` : ""}`}>
            <Each of={row()} key="index">{(cell, index) => <Cell text={cell()} index={index()} />}</Each>
          </View>
        )}
      </Each>
    </View>
  );
};

const Progress: Part = (props) => {
  const max = () => props.view.number("max", 100);
  const share = () => Math.max(0, Math.min(1, props.view.number("value", 0) / max()));
  return (
    <View class="w-full gap-2">
      <If when={props.view.words("label")}>
        <View class="flex-row items-baseline justify-between gap-3">
          <Text class="text-[14px] text-foreground">{props.view.words("label")}</Text>
          <Text class="text-[14px] text-muted-foreground" style={{ fontVariant: ["tabular-nums"] }}>{props.view.words("detail") || `${Math.round(share() * 100)}%`}</Text>
        </View>
      </If>
      <View class="h-2 w-full overflow-hidden rounded-full bg-foreground/[0.09]">
        <View class="h-2 rounded-full bg-foreground" style={{ width: `${share() * 100}%` }} />
      </View>
    </View>
  );
};

const diffViews = () => [t("replyUi.diff.changes"), t("replyUi.diff.before"), t("replyUi.diff.after")];

const Diff: Part = (props) => {
  const at = signal(0);
  const pieces = () => {
    if (at() === 1) return [{ kind: "same" as const, text: props.view.words("before") }];
    if (at() === 2) return [{ kind: "same" as const, text: props.view.words("after") }];
    return wordDiff(props.view.words("before"), props.view.words("after"));
  };
  return (
    <View testID="reply-diff" class="w-full gap-2.5">
      <TabRow labels={diffViews()} at={at()} onPick={at.set} />
      <If when={at() !== 0}>
        <Text class="text-[16px] leading-[26px] text-foreground">{pieces()[0]!.text}</Text>
      </If>
      <If when={at() === 0}>
        <View accessibilityLabel={pieces().map((piece) => piece.text).join("")} class="w-full flex-row flex-wrap items-center">
          <Each of={diffWords(pieces())} key="index">
            {(word) => (
              <View
                class={`${word().kind === "added" ? "bg-status-running/20" : ""} ${word().first ? "rounded-l-[5px] pl-[2px]" : ""} ${word().last ? "rounded-r-[5px] pr-[2px]" : ""} ${word().blank ? "h-6 w-[4.5px]" : ""}`}
                style={{ borderCurve: "continuous" }}
              >
                <If when={!word().blank}>
                  <Text
                    class={`text-[16px] leading-[24px] ${word().kind === "removed" ? "text-muted-foreground" : "text-foreground"}`}
                    style={{ textDecorationLine: word().kind === "removed" ? "line-through" : "none" }}
                  >
                    {word().text}
                  </Text>
                </If>
              </View>
            )}
          </Each>
        </View>
      </If>
      <If when={at() === 0}>
        <View class="flex-row items-center gap-3">
          <Text class="text-[13px] text-muted-foreground" style={{ textDecorationLine: "line-through" }}>{t("replyUi.diff.removed")}</Text>
          <View class="flex-row items-center gap-1.5">
            <View class="h-3 w-3 rounded-[4px] bg-status-running/20" />
            <Text class="text-[13px] text-muted-foreground">{t("replyUi.diff.added")}</Text>
          </View>
        </View>
      </If>
    </View>
  );
};

export const ReplyMediaContext = context<readonly Attachment[]>([]);

const Picture: Part = (props) => {
  const mediaPool = ReplyMediaContext();
  const width = signal(420);
  const image = () => {
    const src = props.view.words("src").trim();
    if (!src) return null;
    if (src.startsWith("local:") || src.startsWith("file://") || src.startsWith("/")) {
      const cleaned = src.replace(/^local:/, "").replace(/^file:\/\//i, "");
      let decoded = cleaned;
      try {
        decoded = decodeURI(cleaned);
      } catch {
        // keep raw path
      }
      return localImage(decoded, `ui-img-${decoded}`, props.view.words("alt") || undefined);
    }
    const ref = parseAttachmentTokenLines(`![${props.view.words("alt") || t("replyUi.imageFallback")}](${src})`)[0];
    const file = ref ? attachmentOf(ref, 0) : null;
    return file?.kind === "image" ? file : null;
  };
  return (
    <View
      class="min-w-0 w-full shrink gap-1.5"
      onLayout={(e) => {
        if (e.bounds.size.width > 0) width.set(e.bounds.size.width);
      }}
    >
      <If when={image()}>{(file) => <AttachmentImage image={file()} maxWidth={width()} among={mediaPool.length > 0 ? mediaPool : [file()]} align="start" />}</If>
      <If when={props.view.words("caption")}>
        <Text class="text-[13px] text-muted-foreground">{props.view.words("caption")}</Text>
      </If>
    </View>
  );
};

const PARTS: Record<string, Part> = {
  Card,
  Columns,
  Row,
  Stack,
  Divider,
  Title,
  Text: PlainText,
  Badge,
  Stat,
  Button: PressButton,
  Slider: SliderPart,
  Counter,
  Choice,
  Tabs,
  Checkbox: CheckRow,
  Switch: SwitchRow,
  Input: InputPart,
  Table: TablePart,
  LineChart,
  BarChart,
  Ranges,
  Steps,
  Progress,
  Diff,
  Image: Picture,
  svg: ReplyDrawing,
};

export function ReplyWaiting() {
  const motion = createMotion({ initial: { opacity: 1 } });
  let top: number | undefined;
  const move = (next: number) => {
    const moved = top !== undefined && top !== next;
    top = next;
    if (moved && !reduceMotion()) void motion.play({ keyframes: { opacity: [0, 1] }, duration: APPEAR_MS, easing: "easeOut" });
  };
  return (
    <View testID="reply-waiting" role="status" accessibilityLabel={t("replyUi.generatingLabel")} onLayout={(e) => move(e.bounds.origin.y)} style={{ opacity: motion.opacity }}>
      <ShimmerText class="text-[13px] text-muted-foreground">{t("replyUi.generating")}</ShimmerText>
    </View>
  );
}

export function UiPart(props: { view: UiView }) {
  const Shown = PARTS[props.view.name] ?? Stack;
  return <Shown view={props.view} />;
}
