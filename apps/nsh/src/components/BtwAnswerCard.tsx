import { Text, View } from "nsh";
import { Button } from "nsh/base";
import { t } from "../i18n";
import { btwCardFor, dismissBtwCard } from "../store/app-store";
import { CopyButton } from "../ui/copy-button";
import { Icon } from "../ui/icons";
import { LoadingLine } from "../ui/loading";
import { CARD_ROW } from "../ui/notice-card";
import { FILL } from "../ui/surface-tokens";

export function BtwAnswerCard(props: { scope: () => string }) {
  const entry = () => btwCardFor(props.scope());

  return (
    <If when={entry()}>
      {(card) => {
        const modeLabel = () => {
          const mode = card().mode;
          if (mode === "native") return t("btw.modeNative");
          if (mode === "isolated_read_only") return t("btw.modeIsolated");
          return t("btw.ephemeralBadge");
        };
        return (
          <View class="pb-2">
            <View
              testID="btw-answer-card"
              style={CARD_ROW.shape}
              class="w-full gap-1.5 px-3 py-2.5 bg-foreground/[0.045] border-[0.5px] border-foreground/[0.08]"
            >
              <View class="flex-row items-center gap-1.5">
                <View class="rounded-[6px] bg-foreground/[0.08] px-1.5 py-0.5">
                  <Text class="font-mono text-[11px] font-medium text-foreground">/btw</Text>
                </View>
                <Text
                  testID="btw-mode-badge"
                  class="flex-1 min-w-0 text-[11.5px] text-muted-foreground"
                  style={{ numberOfLines: 1 }}
                >
                  {`${t("btw.ephemeralBadge")} · ${modeLabel()}`}
                </Text>
                <If when={card().answer}>
                  {(answer) => (
                    <CopyButton
                      testID="btw-copy-btn"
                      text={() => answer()}
                      label={t("btw.copyAnswer")}
                      copiedLabel={t("btw.copiedAnswer")}
                    />
                  )}
                </If>
                <Button
                  testID="btw-dismiss-btn"
                  accessibilityLabel={t("btw.dismissLabel")}
                  onPress={() => dismissBtwCard(card().scope)}
                  class={`h-6 w-6 shrink-0 items-center justify-center rounded-full ${FILL.idle} active:bg-foreground/[0.14]`}
                >
                  <Icon name="close" size={12} tone="muted" />
                </Button>
              </View>

              <Text
                testID="btw-question"
                class="text-[12.5px] leading-[18px] text-muted-foreground"
                style={{ numberOfLines: 2 }}
              >
                {card().question}
              </Text>

              <If when={card().loading}>
                <LoadingLine testID="btw-loading" label={t("btw.thinking")} />
              </If>

              <If when={card().answer}>
                {(answer) => (
                  <View selectable>
                    <Text testID="btw-answer" class="text-[13.5px] leading-[20px] text-foreground">
                      {answer()}
                    </Text>
                  </View>
                )}
              </If>

              <If when={card().error}>
                {(error) => (
                  <Text testID="btw-error" class="text-[13px] leading-[19px] text-status-error">
                    {error()}
                  </Text>
                )}
              </If>
            </View>
          </View>
        );
      }}
    </If>
  );
}
