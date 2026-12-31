import { Image, Scroll, Text, View } from "nsh";
import { Button } from "nsh/base";
import { FEEDBACK_MAX_ATTACHMENTS } from "../../../../../packages/shared/src/tools/remote-access";
import { t } from "../../i18n";
import { Icon } from "../../ui/icons";
import { openImageContextMenu } from "../../ui/image-menu";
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
  onRetry?: (localId: string) => void;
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
                onContextMenu={(e) => {
                  const current = item();
                  if (current.error || current.kind !== "image") return;
                  if (current.previewUri) openImageContextMenu({ dataUri: current.previewUri }, e);
                  else if (current.attachmentId) openImageContextMenu({ attachmentId: current.attachmentId, mime: current.mimeType }, e);
                }}
                style={{ borderCurve: "continuous" }}
                class={`h-[26px] flex-row items-center gap-1.5 rounded-[7px] border-[0.5px] bg-background pl-1.5 pr-1 ${
                  item().error ? "border-status-error/50" : "border-hairline"
                }`}
              >
                <If when={Boolean(item().error)}>
                  <Button
                    testID={`feedback-attachment-retry-${item().localId}`}
                    accessibilityLabel={t("feedback.uploadFailedRetry")}
                    disabled={props.busy}
                    onPress={() => props.onRetry?.(item().localId)}
                    class="flex-row items-center gap-1 hover:opacity-80"
                  >
                    <Icon name="refresh" size={12} tone="error" />
                    <Text
                      class="max-w-[110px] text-[11px] text-status-error"
                      style={{ numberOfLines: 1, textOverflow: "ellipsis-middle" }}
                    >
                      {item().fileName}
                    </Text>
                  </Button>
                </If>
                <If when={!item().error}>
                  <If when={Boolean(item().previewUri)}>
                    <View
                      style={{ width: 18, height: 18, borderRadius: 4, borderCurve: "continuous" }}
                      class="relative overflow-hidden border-[0.5px] border-hairline"
                    >
                      <Image
                        src={item().previewUri!}
                        style={{ width: 18, height: 18 }}
                      />
                      <If when={item().uploading}>
                        <View
                          testID={`feedback-attachment-uploading-${item().localId}`}
                          style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
                          class="items-center justify-center bg-background/60"
                        >
                          <Spinner size={11} />
                        </View>
                      </If>
                    </View>
                  </If>
                  <If when={!item().previewUri && item().uploading}>
                    <View
                      testID={`feedback-attachment-uploading-${item().localId}`}
                      class="h-4 w-4 items-center justify-center"
                    >
                      <Spinner size={12} />
                    </View>
                  </If>
                  <If when={!item().previewUri && !item().uploading}>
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
                </If>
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
