import { Image, Scroll, Text, View } from "nsh";
import { Button } from "nsh/base";
import { FEEDBACK_MAX_ATTACHMENTS } from "../../../../../packages/shared/src/tools/remote-access";
import { t } from "../../i18n";
import { Icon } from "../../ui/icons";
import { Spinner } from "../../ui/loading";
import { NativeTooltip } from "../../ui/native-tooltip";
import { CONTROL_FILL } from "../../ui/primitives";
import {
  type FeedbackAttachmentDraft,
  formatFeedbackAttachmentSize,
} from "./feedback-attachments";

export function FeedbackAttachmentsBar(props: {
  attachments: readonly FeedbackAttachmentDraft[];
  busy: boolean;
  onPick: () => void;
  onRemove: (localId: string) => void;
}) {
  const limitReached = () => props.attachments.length >= FEEDBACK_MAX_ATTACHMENTS;
  const disabled = () => props.busy || limitReached();

  return (
    <View testID="feedback-attachments-bar" class="h-[34px] flex-row items-center gap-2">
      <NativeTooltip text={t("feedback.attach")} placement="top" testID="tooltip-feedback-attach">
        <Button
          testID="feedback-attach-btn"
          accessibilityLabel={t("feedback.attach")}
          disabled={disabled()}
          onPress={props.onPick}
          class={`h-7 w-7 shrink-0 items-center justify-center rounded-full ${
            disabled() ? "bg-foreground/[0.04] opacity-50" : CONTROL_FILL
          }`}
        >
          <Icon name="plus" size={16} tone={disabled() ? "muted" : "fg"} />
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
                class="h-[28px] flex-row items-center gap-1.5 rounded-[7px] border-[0.5px] border-hairline bg-background px-2"
              >
                <If when={item().uploading}>
                  <Spinner size={12} />
                </If>
                <If when={!item().uploading && Boolean(item().previewUri)}>
                  <Image
                    src={item().previewUri!}
                    style={{ width: 18, height: 18, borderRadius: 4, borderCurve: "continuous" }}
                  />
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
                  class="max-w-[120px] text-[11px] text-foreground"
                  style={{ numberOfLines: 1, textOverflow: "ellipsis-middle" }}
                >
                  {item().fileName}
                </Text>
                <Text class="text-[10px] text-muted-foreground">
                  {formatFeedbackAttachmentSize(item().sizeBytes)}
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
