import { createMotion, effect, type InputRef, reduceMotion, signal, Text, untracked, View, type ViewRef } from "nsh";
import { Button, Input } from "nsh/base";
import { secretReceipt, type SecretCardContent, secretTitle } from "../lib/secret-card";
import { bootstrapData, declineSecret, saveSecret } from "../store/app-store";
import { FieldFrame } from "../ui/fields";
import { Icon } from "../ui/icons";
import { KeyCap } from "../ui/key-cap";
import { Spinner } from "../ui/loading";
import { CARD_ROW } from "../ui/notice-card";
import { CONTROL_FILL, MacButton } from "../ui/primitives";
import { FILL } from "../ui/surface-tokens";
import { EngineIconBadge } from "./WebSearchSection";

const MORPH_MS = 320;
const MORPH = { type: "easeOut", duration: MORPH_MS } as const;

const handed = signal<{ requestId: string; value: string } | null>(null);

export function handKeyToCard(requestId: string, value: string) {
  handed.set({ requestId, value });
}

function CardBadge(props: { card: SecretCardContent; saved?: boolean }) {
  const pop = createMotion({ enter: { keyframes: { scale: [0, 1.18, 1], opacity: [0, 1, 1] }, duration: 360, delay: 120, easing: "easeOut" } });
  return (
    <View class="relative shrink-0">
      <If
        when={props.card.engine}
        else={
          <View style={{ borderCurve: "continuous" }} class="h-7 w-7 items-center justify-center rounded-[7px] border-[0.5px] border-hairline bg-background">
            <Icon name="key" size={16} tone="fg" />
          </View>
        }
      >
        {(engine) => <EngineIconBadge id={engine()} />}
      </If>
      <If when={props.saved}>
        <View style={{ ...pop.style, position: "absolute", right: -5, bottom: -5 }} class="h-3.5 w-3.5 items-center justify-center rounded-full bg-status-running">
          <Icon name="check" size={12} tone="primary-fg" />
        </View>
      </If>
    </View>
  );
}

function Receipt(props: { card: SecretCardContent; onReopen: () => void }) {
  const said = () => secretReceipt(props.card);
  return (
    <View testID={`secret-receipt-${props.card.requestId}`} class="flex-row items-center gap-3 py-2 pl-2 pr-2">
      <CardBadge card={props.card} saved={props.card.status === "saved"} />
      <Text class={`shrink-0 ${CARD_ROW.title}`}>{said().text}</Text>
      <If when={said().detail}>
        <Text class={`min-w-0 shrink ${CARD_ROW.detail}`} style={{ numberOfLines: 1 }}>{said().detail}</Text>
      </If>
      <MacButton testID="secret-reopen" label={said().action} accessibilityLabel={`${said().action} ${secretTitle(props.card)}`} onPress={props.onReopen} />
    </View>
  );
}

export function SecretCard(props: { card: SecretCardContent; onView?: (view: ViewRef | undefined) => void }) {
  const value = signal("");
  const shown = signal(false);
  const busy = signal<"save" | "decline" | null>(null);
  const problem = signal("");
  const moved = signal(false);
  const reopened = signal(false);
  const asking = () => reopened() || props.card.status === "waiting";
  let frame: ViewRef | undefined;
  let field: InputRef | undefined;
  const slide = () => {
    if (!reduceMotion()) frame?.animateLayout(MORPH);
  };
  const put = (next: string) => {
    value.set(next);
    problem.set("");
    moved.set(false);
  };
  effect(() => {
    void props.card.status;
    untracked(slide);
  });
  effect(() => {
    const given = handed();
    if (given?.requestId !== props.card.requestId) return;
    untracked(() => {
      put(given.value);
      moved.set(true);
      handed.set(null);
      setTimeout(() => field?.focus(), 0);
    });
  });
  const refusal = (failed: { rejected: boolean; reason: string }) =>
    failed.rejected ? `${props.card.label} 不认这个密钥，没有保存。检查后再试。` : `没有保存：${failed.reason}`;
  const save = async () => {
    const typed = value().trim();
    if (!typed || busy()) return;
    problem.set("");
    moved.set(false);
    busy.set("save");
    const failed = await saveSecret(props.card.requestId, typed);
    busy.set(null);
    if (failed) {
      problem.set(refusal(failed));
      setTimeout(() => {
        field?.focus();
        field?.setSelection(0, value().length);
      }, 0);
      return;
    }
    slide();
    reopened.set(false);
    put("");
    shown.set(false);
  };
  const leave = async () => {
    if (busy()) return;
    if (reopened()) {
      slide();
      reopened.set(false);
      put("");
      return;
    }
    busy.set("decline");
    await declineSecret(props.card.requestId);
    busy.set(null);
    put("");
  };
  const project = () => bootstrapData()?.projects.find((p) => p.id === props.card.projectId)?.name;
  const note = () => {
    if (moved()) return "看起来是密钥，已放到这里，没有发出去。";
    return project() ? `加密保存，只给「${project()}」用` : "加密保存，不会发到对话里";
  };
  return (
    <View
      testID={`secret-card-${props.card.requestId}`}
      ref={(ref) => {
        frame = ref ?? undefined;
      }}
      style={{ borderCurve: "continuous" }}
      class={`max-w-full self-start overflow-hidden rounded-[16px] ${CARD_ROW.fill} ${asking() ? "w-[520px]" : ""}`}
    >
      <If when={asking()} else={<Receipt card={props.card} onReopen={() => { slide(); reopened.set(true); setTimeout(() => field?.focus(), 0); }} />}>
        <View class="gap-3 p-3" ref={(ref) => props.onView?.(ref ?? undefined)}>
          <View class="flex-row items-start gap-3">
            <CardBadge card={props.card} />
            <View class="min-w-0 flex-1">
              <Text class={CARD_ROW.title}>{secretTitle(props.card)}</Text>
              <Text class={CARD_ROW.detail}>{props.card.description}</Text>
            </View>
          </View>
          <FieldFrame class={`pr-1 ${problem() ? "border-status-error" : ""}`}>
            <Input
              testID="secret-input"
              ref={(ref) => {
                field = ref ?? undefined;
              }}
              accessibilityLabel={secretTitle(props.card)}
              masked={!shown()}
              value={value()}
              disabled={busy() !== null}
              onChange={(e) => put(e.value)}
              onSubmit={() => void save()}
              submitBehavior="submit"
              placeholder={`粘贴 ${secretTitle(props.card)}`}
              class="h-6 min-w-0 flex-1 text-[13px] text-foreground"
            />
            <Button
              testID="secret-show"
              accessibilityLabel={shown() ? "隐藏密钥" : "显示密钥"}
              onPress={() => shown.set(!shown())}
              class={`h-6 w-6 items-center justify-center rounded-full ${FILL.idle}`}
            >
              <Icon name={shown() ? "eye-off" : "eye"} size={16} tone="muted" />
            </Button>
          </FieldFrame>
          <View class="flex-row items-center gap-1.5">
            <If when={!problem()}>
              <Icon name="lock" size={12} tone="muted" />
            </If>
            <Text testID="secret-note" role={problem() ? "alert" : undefined} class={`min-w-0 flex-1 text-[12px] leading-[17px] ${problem() ? "text-status-error" : "text-muted-foreground"}`}>
              {problem() || note()}
            </Text>
            <Button
              testID="secret-decline"
              disabled={busy() !== null}
              onPress={() => void leave()}
              class={`h-8 items-center justify-center rounded-full px-3 ${FILL.idle} active:bg-foreground/[0.14]`}
            >
              <Text class="text-[13px] text-foreground">{reopened() ? "取消" : "不提供"}</Text>
            </Button>
            <Button
              testID="secret-save"
              disabled={!value().trim() || busy() !== null}
              onPress={() => void save()}
              class={`h-8 flex-row items-center gap-2 rounded-full pl-3.5 pr-1.5 ${value().trim() ? CONTROL_FILL : "bg-foreground/[0.05]"}`}
            >
              <Text class={`text-[13px] font-medium ${value().trim() ? "text-foreground" : "text-muted-foreground"}`}>
                {busy() === "save" ? (props.card.engine ? "正在测试" : "正在保存") : "保存"}
              </Text>
              <If when={busy() === "save"} else={<KeyCap label="↵" />}>
                <View class="h-5 w-5 items-center justify-center">
                  <Spinner size={14} />
                </View>
              </If>
            </Button>
          </View>
        </View>
      </If>
    </View>
  );
}
