import { colorScheme, signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { notifyTranscriptMediaLoaded } from "../../lib/transcript-follow";
import { t } from "../../i18n";
import type { CodeCardContent } from "../../lib/code-card";
import { projectColorValue } from "../../lib/project-colors";
import { bootstrapData, declineCode, linkCode } from "../../store/app-store";
import { useFallibleAction } from "../../ui/fallible-action";
import { InlineErrorSlot } from "../../ui/feedback";
import { BrandMark, Icon, projectIconName } from "../../ui/icons";
import { CARD_ROW } from "../../ui/notice-card";
import { MacButton } from "../../ui/primitives";
import { SheetButton } from "../../ui/settings-parts";
import { FILL } from "../../ui/surface-tokens";
import { CodeSource, CodeSourceField } from "./CodeSource";

const TILE = "h-7 w-7 shrink-0 items-center justify-center rounded-[7px] border-[0.5px] border-hairline bg-background";

function Receipt(props: { card: CodeCardContent; onReopen: () => void }) {
  const linked = () => props.card.linked;
  return (
    <View testID={`code-receipt-${props.card.requestId}`} class="h-12 flex-row items-center gap-3 px-2.5">
      <View class={TILE} style={{ borderCurve: "continuous" }}>
        <If when={linked()?.repoKind === "github"} else={<Icon name="folder" size={16} tone="fg" />}>
          <BrandMark vendor="github" size={16} />
        </If>
      </View>
      <Text class={`min-w-0 shrink ${CARD_ROW.title}`} style={{ numberOfLines: 1 }}>
        {linked() ? t("codeCard.linked", { code: linked()!.label }) : t("codeCard.declined", { project: props.card.projectName })}
      </Text>
      <If when={linked()} else={<MacButton testID="code-reopen" label={t("codeCard.linkNow")} onPress={props.onReopen} />}>
        <Icon name="check" size={16} tone="running" />
      </If>
    </View>
  );
}

export function CodeCard(props: { card: CodeCardContent }) {
  const action = useFallibleAction<"link" | "decline">({ resetOn: () => props.card.requestId });
  const lastAction = signal<"link" | "decline">("link");
  const source = new CodeSource(() => action.clearError());
  const reopened = signal(false);
  const asking = () => props.card.status === "waiting" || (reopened() && props.card.status === "declined");
  const project = () => bootstrapData()?.projects.find((p) => p.id === props.card.projectId);
  const link = () => {
    const choice = source.choice();
    if (!choice) return;
    lastAction.set("link");
    return action.run(
      async () => {
        const err = await linkCode(props.card.requestId, choice);
        return err ? { ok: false, error: err } : { ok: true };
      },
      { key: "link" },
    );
  };
  const leave = () => {
    if (action.pending()) return;
    source.clear();
    action.clearError();
    if (reopened()) {
      reopened.set(false);
      return;
    }
    lastAction.set("decline");
    return action.run(() => declineCode(props.card.requestId), { key: "decline" });
  };
  const retry = () => {
    if (lastAction() === "decline") void leave();
    else void link();
  };
  return (
    <View
      testID={`code-card-${props.card.requestId}`}
      style={{ borderCurve: "continuous" }}
      class={`mt-1 max-w-full self-start overflow-hidden rounded-[16px] ${CARD_ROW.fill} ${asking() ? "w-[520px]" : ""}`}
    >
      <If when={asking()} else={<Receipt card={props.card} onReopen={() => { reopened.set(true); notifyTranscriptMediaLoaded(); }} />}>
        <View class="gap-3 p-2.5">
          <View class="flex-row items-start gap-3">
            <View class={TILE} style={{ borderCurve: "continuous" }}>
              <Icon
                name={projectIconName(project()?.icon, props.card.projectName)}
                size={16}
                tone="fg"
                color={projectColorValue(project()?.color, colorScheme() === "dark")}
              />
            </View>
            <View class="min-w-0 flex-1">
              <Text class={CARD_ROW.title}>{t("codeCard.title", { project: project()?.name ?? props.card.projectName })}</Text>
              <Text class={CARD_ROW.detail}>{props.card.description}</Text>
            </View>
          </View>
          <View class="h-[34px] flex-row items-center gap-2">
            <View class="min-w-0 flex-1">
              <CodeSourceField source={source} wrong={Boolean(action.error())} onSubmit={() => void link()} />
            </View>
            <If
              when={source.kind() === null}
              else={<SheetButton testID="code-link" label={t("codeCard.link")} primary keys={["↵"]} busy={action.pendingKey() === "link"} disabled={!source.choice()} onPress={() => void link()} />}
            >
              <Button
                testID="code-decline"
                disabled={action.pending()}
                onPress={() => void leave()}
                class={`h-[30px] items-center justify-center rounded-full px-3 ${FILL.idle} active:bg-foreground/[0.14]`}
              >
                <Text class="text-[13px] text-foreground">{reopened() ? t("codeCard.cancel") : t("codeCard.decline")}</Text>
              </Button>
            </If>
          </View>
          <InlineErrorSlot slotTestID="code-problem-slot" testID="code-problem" message={action.error()} onRetry={retry} onDismiss={action.clearError} />
        </View>
      </If>
    </View>
  );
}
