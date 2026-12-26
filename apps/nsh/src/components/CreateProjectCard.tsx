import { signal, Text, View } from "nsh";
import { Button, Input } from "nsh/base";
import { t } from "../i18n";
import type { CreateProjectCardContent } from "../lib/code-card";
import { approveCreateProject, declineCreateProject } from "../store/app-store";
import { BrandMark, Icon } from "../ui/icons";
import { CARD_ROW } from "../ui/notice-card";
import { MacButton } from "../ui/primitives";
import { SheetButton } from "../ui/settings-parts";
import { FILL } from "../ui/surface-tokens";
import { CodeSource, CodeSourceField } from "./CodeSource";

const TILE = "h-7 w-7 shrink-0 items-center justify-center rounded-[7px] border-[0.5px] border-hairline bg-background";

function Receipt(props: { card: CreateProjectCardContent; onReopen: () => void }) {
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
          : t("createProjectCard.declined", { name: props.card.suggestedName })}
      </Text>
      <If
        when={created()}
        else={<MacButton testID="create-project-reopen" label={t("createProjectCard.createNow")} onPress={props.onReopen} />}
      >
        <Icon name="check" size={16} tone="running" />
      </If>
    </View>
  );
}

export function CreateProjectCard(props: { card: CreateProjectCardContent }) {
  const name = signal(props.card.suggestedName);
  const source = new CodeSource(() => problem.set(""));
  const problem = signal("");
  const busy = signal<"create" | "decline" | null>(null);
  const reopened = signal(false);
  const asking = () => props.card.status === "waiting" || (reopened() && props.card.status === "declined");

  const approve = async () => {
    const trimmed = name().trim();
    if (!trimmed || busy()) return;
    problem.set("");
    busy.set("create");
    const repo = source.choice() ?? undefined;
    problem.set((await approveCreateProject(props.card.requestId, trimmed, repo)) ?? "");
    busy.set(null);
  };

  const leave = async () => {
    if (busy()) return;
    source.clear();
    problem.set("");
    if (reopened()) {
      reopened.set(false);
      return;
    }
    busy.set("decline");
    await declineCreateProject(props.card.requestId);
    busy.set(null);
  };

  return (
    <View
      testID={`create-project-card-${props.card.requestId}`}
      style={{ borderCurve: "continuous" }}
      class={`mt-1 max-w-full self-start rounded-[16px] ${CARD_ROW.fill} ${asking() ? "w-[520px]" : ""}`}
    >
      <If when={asking()} else={<Receipt card={props.card} onReopen={() => reopened.set(true)} />}>
        <View class="gap-3 p-2.5">
          <View class="flex-row items-start gap-3">
            <View class={TILE} style={{ borderCurve: "continuous" }}>
              <Icon name="folder" size={16} tone="fg" />
            </View>
            <View class="min-w-0 flex-1 gap-1.5">
              <Text class={CARD_ROW.title}>{t("createProjectCard.title", { name: name().trim() || props.card.suggestedName })}</Text>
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
              if (problem()) problem.set("");
            }}
            onSubmit={() => void approve()}
            class="h-[34px] rounded-[10px] border-[0.5px] border-hairline bg-background px-2.5 text-[13px] text-foreground"
          />
          <View class="min-w-0">
            <CodeSourceField source={source} wrong={problem().length > 0} onSubmit={() => void approve()} />
          </View>
          <View class="flex-row items-center justify-end gap-2">
            <Button
              testID="create-project-decline"
              disabled={busy() !== null}
              onPress={() => void leave()}
              class={`h-[30px] items-center justify-center rounded-full px-3 ${FILL.idle} active:bg-foreground/[0.14]`}
            >
              <Text class="text-[13px] text-foreground">
                {reopened() ? t("createProjectCard.cancel") : t("createProjectCard.decline")}
              </Text>
            </Button>
            <SheetButton
              testID="create-project-approve"
              label={t("createProjectCard.create")}
              primary
              keys={["↵"]}
              busy={busy() === "create"}
              disabled={!name().trim() || busy() !== null}
              onPress={() => void approve()}
            />
          </View>
          <If when={problem()}>
            <Text testID="create-project-problem" role="alert" class="text-[12px] leading-[17px] text-status-error">
              {problem()}
            </Text>
          </If>
        </View>
      </If>
    </View>
  );
}
