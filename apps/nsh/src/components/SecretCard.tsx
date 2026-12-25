import { createMotion, effect, type InputRef, reduceMotion, signal, Text, untracked, View, type ViewRef } from "nsh";
import { Button, Input } from "nsh/base";
import { t } from "../i18n";
import { secretReceipt, type SecretCardContent, secretTitle } from "../lib/secret-card";
import { bootstrapData, declineSecret, saveSecret } from "../store/app-store";
import { FieldFrame } from "../ui/fields";
import { Icon } from "../ui/icons";
import { CARD_ROW } from "../ui/notice-card";
import { MacButton } from "../ui/primitives";
import { SheetButton } from "../ui/settings-parts";
import { FILL } from "../ui/surface-tokens";
import { EngineIconBadge, KeyPageButton } from "./WebSearchSection";

const FOLD_MS = 240;
const FOLD = { type: "easeOut", duration: FOLD_MS } as const;
const CLEAR_MS = 110;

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

function Receipt(props: { card: SecretCardContent; folding: boolean; onReopen: () => void }) {
  const said = () => secretReceipt(props.card);
  const arrive = createMotion({ enter: { keyframes: { opacity: [0, 1] }, duration: FOLD_MS - CLEAR_MS, delay: props.folding ? CLEAR_MS : 0, easing: "easeOut" } });
  return (
    <View testID={`secret-receipt-${props.card.requestId}`} style={{ opacity: arrive.opacity }} class="h-12 flex-row items-center gap-3 pl-[50px] pr-2.5">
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
  const answered = signal(false);
  const formShown = signal(untracked(asking));
  const formWidth = signal(520);
  const form = createMotion({ initial: { opacity: 1 } });
  let frame: ViewRef | undefined;
  let field: InputRef | undefined;
  const put = (next: string) => {
    value.set(next);
    problem.set("");
    moved.set(false);
  };
  let wasAsking = untracked(asking);
  effect(() => {
    const now = asking();
    if (now === wasAsking) return;
    wasAsking = now;
    untracked(() => {
      if (!reduceMotion()) frame?.animateLayout(FOLD);
      if (now) {
        busy.set(null);
        answered.set(props.card.status !== "waiting");
        formShown.set(true);
        void form.play({ keyframes: { opacity: [0, 1] }, duration: FOLD_MS - CLEAR_MS, delay: CLEAR_MS / 2, easing: "easeOut" });
        return;
      }
      void form.play({ keyframes: { opacity: [0] }, duration: CLEAR_MS, easing: "easeOut" }).then(({ finished }) => {
        if (!finished || asking()) return;
        formShown.set(false);
        busy.set(null);
        put("");
        shown.set(false);
      });
    });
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
    failed.rejected ? t("secretCard.rejected", { label: props.card.label }) : t("secretCard.saveFailed", { reason: failed.reason });
  const save = async () => {
    const typed = value().trim();
    if (!typed || busy()) return;
    problem.set("");
    moved.set(false);
    busy.set("save");
    const failed = await saveSecret(props.card.requestId, typed);
    if (failed) {
      busy.set(null);
      problem.set(refusal(failed));
      setTimeout(() => {
        field?.focus();
        field?.setSelection(0, value().length);
      }, 0);
      return;
    }
    reopened.set(false);
  };
  const leave = async () => {
    if (busy()) return;
    if (reopened()) {
      reopened.set(false);
      return;
    }
    busy.set("decline");
    await declineSecret(props.card.requestId);
    if (asking()) busy.set(null);
  };
  const project = () => bootstrapData()?.projects.find((p) => p.id === props.card.projectId)?.name;
  const note = () => {
    if (busy() === "save") return props.card.engine ? t("secretCard.testing") : t("secretCard.saving");
    if (moved()) return t("secretCard.moved");
    return project() ? t("secretCard.projectHint", { project: project() ?? "" }) : t("secretCard.defaultHint");
  };
  return (
    <View
      testID={`secret-card-${props.card.requestId}`}
      ref={(ref) => {
        frame = ref ?? undefined;
      }}
      style={{ borderCurve: "continuous" }}
      class={`relative z-10 mt-1 max-w-full self-start overflow-hidden rounded-[16px] bg-background ${asking() ? "w-[520px]" : ""}`}
    >
      <View class={`absolute inset-0 ${CARD_ROW.fill}`} />
      <View testID="secret-badge" class="absolute left-2.5 top-2.5 z-10">
        <CardBadge card={props.card} saved={!asking() && props.card.status === "saved"} />
      </View>
      <If when={!asking()}>
        <Receipt
          card={props.card}
          folding={formShown()}
          onReopen={() => {
            reopened.set(true);
            setTimeout(() => field?.focus(), 0);
          }}
        />
      </If>
      <If when={formShown()}>
        <View
          class={`gap-3 p-2.5 ${asking() ? "" : "absolute left-0 top-0"}`}
          style={{ opacity: form.opacity, width: asking() ? undefined : formWidth(), pointerEvents: asking() ? "auto" : "none" }}
          onLayout={(e) => {
            if (asking()) formWidth.set(e.bounds.size.width);
          }}
          ref={(ref) => props.onView?.(ref ?? undefined)}
        >
          <View class="flex-row items-start gap-3 pl-10">
            <View class="min-w-0 flex-1">
              <Text class={CARD_ROW.title}>{secretTitle(props.card)}</Text>
              <Text class={CARD_ROW.detail}>{props.card.description}</Text>
            </View>
            <If when={props.card.engine}>{(engine) => <KeyPageButton engine={engine()} />}</If>
          </View>
          <FieldFrame class="pr-1" wrong={problem().length > 0}>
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
              placeholder={t("secretCard.pastePlaceholder", { title: secretTitle(props.card) })}
              class="h-6 min-w-0 flex-1 text-[13px] text-foreground"
            />
            <Button
              testID="secret-show"
              accessibilityLabel={shown() ? t("secretCard.hideKey") : t("secretCard.showKey")}
              onPress={() => shown.set(!shown())}
              class={`h-6 w-6 items-center justify-center rounded-full ${FILL.idle}`}
            >
              <Icon name={shown() ? "eye-off" : "eye"} size={16} tone="muted" />
            </Button>
          </FieldFrame>
          <View class="flex-row items-center gap-1.5">
            <Icon name={problem() ? "x-circle" : "lock"} size={12} tone={problem() ? "error" : "muted"} />
            <Text testID="secret-note" role={problem() ? "alert" : undefined} class={`min-w-0 flex-1 text-[12px] leading-[17px] ${problem() ? "text-status-error" : "text-muted-foreground"}`}>
              {problem() || note()}
            </Text>
            <Button
              testID="secret-decline"
              disabled={busy() !== null}
              onPress={() => void leave()}
              class={`h-[30px] items-center justify-center rounded-full px-3 ${FILL.idle} active:bg-foreground/[0.14]`}
            >
              <Text class="text-[13px] text-foreground">{answered() ? t("secretCard.cancel") : t("secretCard.decline")}</Text>
            </Button>
            <SheetButton
              testID="secret-save"
              label={t("secretCard.save")}
              primary
              keys={["↵"]}
              busy={busy() === "save"}
              disabled={!value().trim()}
              onPress={() => void save()}
            />
          </View>
        </View>
      </If>
    </View>
  );
}
