import { cleanup, effect, Image, keymap, openUrl, signal, Text, untracked, View } from "nsh";
import { Input } from "nsh/base";
import process from "process";
import nshConfig from "../../../nsh.json";
import { uploadAttachment } from "../../api/cairn-client";
import {
  feedbackErrorMessageKey,
  newFeedbackReportId,
  probeFeedbackAfterFailure,
  submitFeedbackToServer,
} from "../../api/feedback";
import type { ActiveView } from "../../api/types";
import { isReadyHostConfig } from "../../api/types";
import { t } from "../../i18n";
import { platformSystemSummary } from "../../lib/platform";
import { RequestError } from "../../lib/request-error";
import { activeView, appReleaseChannel, getAppVersionInfo, hostConfig } from "../../store/app-store";
import { AppScroll } from "../../ui/app-scroll";
import { SHEET_TEXTAREA } from "../../ui/fields";
import { Icon } from "../../ui/icons";
import { MacButton } from "../../ui/primitives";
import { FormSheet } from "../../ui/settings-parts";
import { FeedbackAttachmentsBar } from "./FeedbackAttachmentsBar";
import {
  createImagePreviewUri,
  type FeedbackAttachmentDraft,
  formatFeedbackAttachmentSize,
  pickFeedbackFiles,
  readClipboardFeedbackImage,
  readDroppedFeedbackFiles,
  toFeedbackAttachmentPayload,
  validateFeedbackFile,
} from "./feedback-attachments";

export const feedbackSheetOpen = signal(false);

const screenNames: Record<ActiveView["kind"], string> = {
  coordinator: "Coordinator",
  worker: "Worker",
  project: "Project",
};

type feedbackStep = "compose" | "preview" | "settled";

export function FeedbackSheet() {
  const system = platformSystemSummary(process.arch);
  const version = getAppVersionInfo().version || nshConfig.version;
  const build = `${appReleaseChannel()} ${version}`;
  const route = () => `${screenNames[activeView().kind]} · Cairn ${build} · ${system}`;
  const draft = signal("");
  const step = signal<feedbackStep>("compose");
  const busy = signal(false);
  const error = signal<string | null>(null);
  const outcome = signal<"sent" | "queued" | null>(null);
  const issueUrl = signal<string | null>(null);
  const attachments = signal<FeedbackAttachmentDraft[]>([]);
  const fileDropActive = signal(false);
  let reportId = newFeedbackReportId();
  let lastAttemptedKey: string | null = null;
  let epoch = 0;
  let attachmentSeq = 0;

  const hasUploading = () => attachments().some((item) => item.uploading);
  const isSettled = () => step() === "settled";
  const isPreview = () => step() === "preview";
  const isCompose = () => step() === "compose";

  const resetState = () => {
    epoch += 1;
    draft.set("");
    step.set("compose");
    busy.set(false);
    error.set(null);
    outcome.set(null);
    issueUrl.set(null);
    attachments.set([]);
    fileDropActive.set(false);
    reportId = newFeedbackReportId();
    lastAttemptedKey = null;
  };

  const closeSheet = () => {
    resetState();
    feedbackSheetOpen.set(false);
  };

  const attachFiles = async (files: readonly File[]) => {
    if (files.length === 0 || untracked(busy) || !untracked(isCompose)) return;
    const host = hostConfig();
    if (!host || !isReadyHostConfig(host)) {
      error.set(t("feedback.errNetwork"));
      return;
    }
    const runEpoch = epoch;
    for (const file of files) {
      const check = validateFeedbackFile(file, untracked(attachments));
      if (!check.ok) {
        error.set(t(check.errorKey));
        continue;
      }
      error.set(null);
      attachmentSeq += 1;
      const localId = `fbatt-${attachmentSeq}`;
      const previewUri = await createImagePreviewUri(file, check.mimeType);
      if (runEpoch !== epoch) return;
      attachments.update((prev) => [
        ...prev,
        {
          localId,
          fileName: file.name,
          mimeType: check.mimeType,
          sizeBytes: file.size,
          kind: check.kind,
          uploading: true,
          ...(previewUri ? { previewUri } : {}),
        },
      ]);
      void (async () => {
        try {
          const uploaded = await uploadAttachment(host, file, "message");
          if (runEpoch !== epoch) return;
          attachments.update((prev) =>
            prev.map((item) =>
              item.localId === localId
                ? {
                    ...item,
                    attachmentId: uploaded.attachmentId,
                    mimeType: uploaded.mimeType || item.mimeType,
                    sizeBytes: uploaded.sizeBytes || item.sizeBytes,
                    uploading: false,
                  }
                : item,
            ),
          );
        } catch {
          if (runEpoch !== epoch) return;
          attachments.update((prev) => prev.filter((item) => item.localId !== localId));
          error.set(t("feedback.errAttachmentUpload"));
        }
      })();
    }
  };

  const removeAttachment = (localId: string) => {
    if (untracked(busy) || !untracked(isCompose)) return;
    attachments.update((prev) => prev.filter((item) => item.localId !== localId));
  };

  const handlePickFiles = async () => {
    if (untracked(busy) || !untracked(isCompose)) return;
    try {
      const { files, tooLarge } = await pickFeedbackFiles();
      if (tooLarge) error.set(t("feedback.errAttachmentSize"));
      if (files.length > 0) await attachFiles(files);
    } catch {
      error.set(t("feedback.errAttachmentUpload"));
    }
  };

  const handleDropUris = async (uris: readonly string[]) => {
    fileDropActive.set(false);
    if (untracked(busy) || !untracked(isCompose)) return;
    const { files, errorKey } = await readDroppedFeedbackFiles(uris);
    if (errorKey) error.set(t(errorKey));
    if (files.length > 0) await attachFiles(files);
  };

  effect(() => {
    if (!feedbackSheetOpen() || !isCompose()) return;
    const stop = keymap.bind("mod+v", () => {
      if (untracked(busy) || !untracked(isCompose)) return;
      void readClipboardFeedbackImage().then((file) => {
        if (file) void attachFiles([file]);
      });
    });
    cleanup(stop);
  });

  const openPreview = () => {
    const message = untracked(draft).trim();
    if (!message || untracked(busy) || untracked(hasUploading) || !untracked(isCompose)) return;
    error.set(null);
    fileDropActive.set(false);
    step.set("preview");
  };

  const backToCompose = () => {
    if (untracked(busy) || !untracked(isPreview)) return;
    error.set(null);
    step.set("compose");
  };

  const submit = async () => {
    const message = untracked(draft).trim();
    if (!message || untracked(busy) || !untracked(isPreview) || untracked(hasUploading)) return;
    const runEpoch = epoch;
    const screen = untracked(route);
    const readyAttachments = toFeedbackAttachmentPayload(untracked(attachments));
    const contentKey = JSON.stringify([message, true, screen, readyAttachments]);
    if (contentKey !== lastAttemptedKey) {
      if (lastAttemptedKey !== null) reportId = newFeedbackReportId();
      lastAttemptedKey = contentKey;
    }
    error.set(null);
    busy.set(true);
    try {
      const res = await submitFeedbackToServer({
        message,
        route: screen,
        includeLogs: true,
        reportId,
        ...(readyAttachments.length > 0 ? { attachments: readyAttachments } : {}),
      });
      if (runEpoch !== epoch) return;
      step.set("settled");
      outcome.set(res.status);
      issueUrl.set(
        res.status === "sent" && res.issueUrl !== null && res.issueUrl.startsWith("https://")
          ? res.issueUrl
          : null,
      );
    } catch (err) {
      if (runEpoch !== epoch) return;
      if (!(err instanceof RequestError && err.status === 422)) {
        const probed = await probeFeedbackAfterFailure(reportId);
        if (runEpoch !== epoch) return;
        if (probed && probed !== "rejected") {
          step.set("settled");
          outcome.set(probed.status);
          issueUrl.set(
            probed.status === "sent" && probed.issueUrl !== null && probed.issueUrl.startsWith("https://")
              ? probed.issueUrl
              : null,
          );
          return;
        }
        if (probed === "rejected") {
          error.set(t("feedback.errRejected"));
          return;
        }
      }
      error.set(t(feedbackErrorMessageKey(err)));
    } finally {
      if (runEpoch === epoch) busy.set(false);
    }
  };

  const confirmLabel = () => {
    if (isSettled()) return t("feedback.done");
    if (isCompose()) return t("feedback.preview");
    return error() ? t("feedback.retry") : t("feedback.submit");
  };

  return (
    <FormSheet
      testID="feedback-sheet"
      open={feedbackSheetOpen()}
      icon={<Icon name="bug" size={18} tone="fg" />}
      title={isPreview() ? t("feedback.previewTitle") : t("feedback.title")}
      named
      width={460}
      enterMode="multiline"
      closeOnBackdropPress={!busy()}
      confirm={confirmLabel()}
      busy={busy()}
      disabled={isSettled() ? false : draft().trim() === "" || hasUploading()}
      error={error()}
      onDismissError={() => error.set(null)}
      settled={isSettled()}
      onConfirm={() => {
        if (untracked(isSettled)) closeSheet();
        else if (untracked(isCompose)) openPreview();
        else void submit();
      }}
      onClose={closeSheet}
      footer={
        isPreview() ? (
          <MacButton
            testID="feedback-preview-back"
            label={t("feedback.back")}
            disabled={busy()}
            onPress={backToCompose}
          />
        ) : isSettled() && issueUrl() ? (
          <MacButton
            testID="feedback-view-issue"
            label={t("feedback.viewIssue")}
            onPress={() => {
              const url = untracked(issueUrl);
              if (url && url.startsWith("https://")) void openUrl(url);
            }}
          />
        ) : undefined
      }
    >
      <View
        testID="feedback-dropzone"
        class={isSettled() ? "h-[212px] justify-center" : "h-[212px]"}
        onFileDragEnter={() => {
          if (!untracked(busy) && untracked(isCompose)) fileDropActive.set(true);
        }}
        onFileDragLeave={() => fileDropActive.set(false)}
        onFileDrop={(e) => void handleDropUris(e.uris)}
      >
        {isSettled() ? (
          <View testID="feedback-settled" class="items-center gap-2">
            <Icon name="check" size={24} tone="fg" />
            <Text class="text-[14px] font-medium text-foreground">
              {outcome() === "sent" ? t("feedback.sentTitle") : t("feedback.queuedTitle")}
            </Text>
            <Text class="text-center text-[12px] text-muted-foreground">
              {outcome() === "sent" ? t("feedback.sentBody") : t("feedback.queuedBody")}
            </Text>
          </View>
        ) : isPreview() ? (
          <AppScroll testID="feedback-preview" class="flex-1">
            <View class="gap-2.5 pr-1">
              <View
                style={{ borderCurve: "continuous" }}
                class="rounded-[12px] bg-card px-3.5 py-2.5"
              >
                <Text
                  testID="feedback-preview-message"
                  class="text-[13px] leading-[19px] text-foreground"
                >
                  {draft().trim()}
                </Text>
              </View>
              <If when={attachments().length > 0}>
                <View testID="feedback-preview-attachments" class="flex-row flex-wrap gap-1.5">
                  <Each of={attachments()} key={(item) => item.localId}>
                    {(item) => (
                      <View
                        testID={`feedback-preview-attachment-${item().localId}`}
                        style={{ borderCurve: "continuous" }}
                        class="h-[28px] flex-row items-center gap-1.5 rounded-[7px] border-[0.5px] border-hairline bg-background px-2"
                      >
                        <If when={Boolean(item().previewUri)}>
                          <Image
                            src={item().previewUri!}
                            style={{ width: 18, height: 18, borderRadius: 4, borderCurve: "continuous" }}
                          />
                        </If>
                        <If when={!item().previewUri}>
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
                          class="max-w-[140px] text-[11px] text-foreground"
                          style={{ numberOfLines: 1, textOverflow: "ellipsis-middle" }}
                        >
                          {item().fileName}
                        </Text>
                        <Text class="text-[10px] text-muted-foreground">
                          {formatFeedbackAttachmentSize(item().sizeBytes)}
                        </Text>
                      </View>
                    )}
                  </Each>
                </View>
              </If>
              <View
                testID="feedback-preview-meta"
                style={{ borderCurve: "continuous" }}
                class="gap-1.5 rounded-[10px] bg-foreground/[0.03] px-3 py-2"
              >
                <Text
                  testID="feedback-preview-route"
                  class="text-[12px] text-muted-foreground"
                >
                  {route()}
                </Text>
                <View class="flex-row items-center gap-1.5">
                  <Icon name="file-text" size={12} tone="muted" />
                  <Text
                    testID="feedback-preview-logs"
                    class="text-[12px] text-muted-foreground"
                  >
                    {t("feedback.previewLogsIncluded")}
                  </Text>
                </View>
              </View>
            </View>
          </AppScroll>
        ) : (
          <View class="flex-1 gap-2.5">
            <Input
              testID="feedback-message"
              multiline
              autoFocus
              value={draft()}
              onChange={(e) => draft.set(e.value)}
              placeholder={t("feedback.messagePlaceholder")}
              style={{ borderCurve: "continuous" }}
              class={`flex-1 ${SHEET_TEXTAREA} ${fileDropActive() ? "border-accent" : ""}`}
            />
            <FeedbackAttachmentsBar
              attachments={attachments()}
              busy={busy()}
              onPick={() => void handlePickFiles()}
              onRemove={removeAttachment}
            />
          </View>
        )}
      </View>
    </FormSheet>
  );
}
