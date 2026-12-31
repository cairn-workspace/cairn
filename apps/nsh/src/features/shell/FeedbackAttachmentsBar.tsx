import { Image, Scroll, Text, View } from "nsh";
import { Button } from "nsh/base";
import { FEEDBACK_MAX_ATTACHMENTS } from "../../../../../packages/shared/src/tools/remote-access";
import { t } from "../../i18n";
import { Icon } from "../../ui/icons";
import { Spinner } from "../../ui/loading";
import { NativeTooltip } from "../../ui/native-tooltip";
import { CONTROL_FILL } from "../../ui/primitives";
import { type FeedbackAttachmentDraft } from "./feedback-attachments";

export function FeedbackAttachmentsBar(props: {
  attachments: readonly FeedbackAttachmentDraft[];
  fileDropActive: boolean;
  busy: boolean;
  onPick: () => void;
  onRemove: (localId: string) => void;
}) {
  const full = () => props.busy || props.attachments.length >= FEEDBACK_MAX_ATTACHMENTS;
  return (
    <View
      testID="feedback-attachments-bar"
      class="h-[36px] flex-row items-center gap-1.5 px-2 pb-1.5"
    >
      <NativeTooltip text={t("feedback.attach")} placement="top" testID="tooltip-feedback-attach">
        <Button
          testID="feedback-attach-btn"
          accessibilityLabel={t("feedback.attach")}
          disabled={full()}
          onPress={props.onPick}
          class={`h-7 w-7 shrink-0 items-center justify-center rounded-full ${
            full() ? "bg-foreground/[0.05] opacity-40" : CONTROL_FILL
          }`}
        >
          <Icon name="plus" size={16} tone={full() ? "muted" : "fg"} />
        </Button>
      </NativeTooltip>
      <If when={props.attachments.length > 0}>
        <Scroll
          horizontal
          class="min-w-0 flex-1"
          contentClass="flex-row items-center gap-1.5"
        >
          <Each of={props.attachments} key={(item) => item.localId}>
            {(item) => (
              <View
                testID={`feedback-attachment-${item().localId}`}
                style={{ borderCurve: "continuous" }}
                class="h-[26px] flex-row items-center gap-1.5 rounded-[7px] border-[0.5px] border-hairline bg-background pl-1.5 pr-1"
              >
                <If when={item().uploading}>
                  <Spinner size={12} />
                </If>
                <If when={!item().uploading && Boolean(item().previewUri)}>
                  <View
                    style={{ width: 18, height: 18, borderRadius: 4, borderCurve: "continuous" }}
                    class="overflow-hidden border-[0.5px] border-hairline"
                  >
                    <Image
                      src={item().previewUri!}
                      style={{ width: 18, height: 18 }}
                    />
                  </View>
                </If>
                <If when={!item().uploading && !item().previewUri}>
                  <Icon
                    name={
                      item().kind === "video"
                        ? "film"
                        : item().kind === "image"
                          ? "image"
                          : "file"
                    }
                    size={12}
                    tone="muted"
                  />
                </If>
                <Text
                  class="max-w-[110px] text-[11px] text-foreground"
                  style={{ numberOfLines: 1, textOverflow: "ellipsis-middle" }}
                >
                  {item().fileName}
                </Text>
                <Button
                  testID={`feedback-attachment-remove-${item().localId}`}
                  accessibilityLabel={t("feedback.removeAttachment", { name: item().fileName })}
                  disabled={props.busy}
                  onPress={() => props.onRemove(item().localId)}
                  class="p-0.5 hover:opacity-70"
                >
                  <Icon name="close" size={12} tone="muted" />
                </Button>
              </View>
            )}
          </Each>
        </Scroll>
      </If>
    </View>
  );
}
