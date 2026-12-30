import { signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { t } from "../../i18n";
import type { ProjectCreateCardContent } from "../../lib/code-card";
import { approveCreateProject, declineCreateProject } from "../../store/app-store";
import { useFallibleAction } from "../../ui/fallible-action";
import { InlineError } from "../../ui/feedback";
import { SHEET_INPUT } from "../../ui/fields";
import { BrandMark, Icon } from "../../ui/icons";
import { CARD_ROW } from "../../ui/notice-card";
import { SheetButton } from "../../ui/settings-parts";
import { FILL } from "../../ui/surface-tokens";
import { CodeSource, CodeSourceField } from "../preview/CodeSource";

const TILE = "h-7 w-7 shrink-0 items-center justify-center rounded-[7px] border-[0.5px] border-hairline bg-background";

function Receipt(props: { card: ProjectCreateCardContent }) {
  const created = () => props.card.created;
  return (
    <View testID={`create-project-receipt-${props.card.requestId}`} class="h-12 flex-row items-center gap-3 px-2.5">
      <View class={TILE} style={{ borderCurve: "continuous" }}>
        <If when={created()?.linked?.repoKind === "github"} else={<Icon name="folder" size={16} tone="fg" />}>
          <BrandMark vendor="github" size={16} />
        </If>
      </View>
      <Text class={`min-w-0 shrink ${CARD_ROW.title}`} style={{ numberOfLines: 1 }}>
        {created()
          ? created()!.linked
            ? t("createProjectCard.createdWithRepo", {
                name: created()!.projectName,
                code: created()!.linked!.label,
              })
            : t("createProjectCard.created", { name: created()!.projectName })
          : t("createProjectCard.declined", { name: props.card.proposedName })}
      </Text>
      <If when={created()}>
        <Icon name="check" size={16} tone="running" />
      </If>
    </View>
  );
}

export function CreateProjectCard(props: { card: ProjectCreateCardContent }) {
  const name = signal(props.card.proposedName);
  const action = useFallibleAction<"create" | "decline">({ resetOn: () => props.card.requestId });
  const lastAction = signal<"create" | "decline">("create");
  const source = new CodeSource(() => action.clearError());
  const asking = () => props.card.status === "waiting";

  const approve = () => {
    const trimmed = name().trim();
    if (!trimmed) return;
    lastAction.set("create");
    const repo = source.choice() ?? undefined;
    return action.run(
      async () => {
        const err = await approveCreateProject(props.card.requestId, trimmed, repo);
        return err ? { ok: false, error: err } : { ok: true };
      },
      { key: "create" },
    );
  };

  const leave = () => {
    if (action.pending()) return;
    source.clear();
    action.clearError();
    lastAction.set("decline");
    return action.run(() => declineCreateProject(props.card.requestId), { key: "decline" });
  };

  const retry = () => {
    if (lastAction() === "decline") void leave();
    else void approve();
  };

  return (
    <View
      testID={`create-project-card-${props.card.requestId}`}
      style={{ borderCurve: "continuous" }}
      class={`mt-1 max-w-full self-start rounded-[16px] ${CARD_ROW.fill} ${asking() ? "w-[520px]" : ""}`}
    >
      <If when={asking()} else={<Receipt card={props.card} />}>
        <View class="gap-3 p-2.5">
          <View class="flex-row items-start gap-3">
            <View class={TILE} style={{ borderCurve: "continuous" }}>
              <Icon name="folder" size={16} tone="fg" />
            </View>
            <View class="min-w-0 flex-1 gap-1.5">
              <Text class={CARD_ROW.title}>{t("createProjectCard.title", { name: name().trim() || props.card.proposedName })}</Text>
              <If when={props.card.description}>
                <Text class={CARD_ROW.detail}>{props.card.description}</Text>
              </If>
            </View>
          </View>
          <Input
            testID="create-project-name"
            value={name()}
            placeholder={t("createProjectCard.namePlaceholder")}
            onChange={(e) => {
              name.set(e.value);
              if (action.error()) action.clearError();
            }}
            onSubmit={() => void approve()}
            class={SHEET_INPUT}
          />
          <View class="min-w-0">
            <CodeSourceField source={source} wrong={Boolean(action.error())} onSubmit={() => void approve()} />
          </View>
          <View class="flex-row items-center justify-end gap-2">
            <Button
              testID="create-project-decline"
              disabled={action.pending()}
              onPress={() => void leave()}
              class={`h-[30px] items-center justify-center rounded-full px-3 ${FILL.idle} active:bg-foreground/[0.14]`}
            >
              <Text class="text-[13px] text-foreground">{t("createProjectCard.decline")}</Text>
            </Button>
            <SheetButton
              testID="create-project-approve"
              label={t("createProjectCard.create")}
              primary
              keys={["↵"]}
              busy={action.pendingKey() === "create"}
              disabled={!name().trim() || action.pending()}
              onPress={() => void approve()}
            />
          </View>
          <If when={action.error()}>
            {(message) => (
              <InlineError testID="create-project-problem" message={message()} onRetry={retry} onDismiss={action.clearError} />
            )}
          </If>
        </View>
      </If>
    </View>
  );
}
