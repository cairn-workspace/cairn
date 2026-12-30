import { Image, Scroll, Text, View } from "nsh";
import { Button } from "nsh/base";
import { FEEDBACK_MAX_ATTACHMENTS } from "../../../../../packages/shared/src/tools/remote-access";
import { t } from "../../i18n";
import { Icon } from "../../ui/icons";
import { Spinner } from "../../ui/loading";
import { MacButton } from "../../ui/primitives";
import {
  type FeedbackAttachmentDraft,
  formatFeedbackAttachmentSize,
} from "./feedback-attachments";

export function FeedbackAttachmentsBar(props: {
  attachments: readonly FeedbackAttachmentDraft[];
  fileDropActive: boolean;
  busy: boolean;
  onPick: () => void;
  onRemove: (localId: string) => void;
}) {
  return (
    <View
      testID="feedback-attachments-bar"
      style={{ borderCurve: "continuous" }}
      class={`h-[40px] flex-row items-center gap-2 rounded-[10px] border-[0.5px] px-2.5 ${
        props.fileDropActive
          ? "border-accent bg-foreground/[0.06]"
          : "border-hairline bg-foreground/[0.03]"
      }`}
    >
      <If
        when={props.attachments.length > 0}
        else={
          <View class="min-w-0 flex-1 flex-row items-center gap-1.5">
            <Icon name="paperclip" size={12} tone="muted" />
            <Text
              testID="feedback-attach-hint"
              class="min-w-0 flex-1 text-[12px] text-muted-foreground"
            >
              {props.fileDropActive ? t("feedback.dropHere") : t("feedback.attachHint")}
            </Text>
          </View>
        }
      >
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
                <Text class="max-w-[110px] text-[11px] text-foreground">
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
      <MacButton
        testID="feedback-attach-btn"
        label={props.attachments.length > 0 ? "+" : t("feedback.attach")}
        disabled={props.busy || props.attachments.length >= FEEDBACK_MAX_ATTACHMENTS}
        onPress={props.onPick}
      />
    </View>
  );
}
