import { cleanup, effect, Image, keymap, openUrl, signal, Text, untracked, View } from "nsh";
import { Button, Input } from "nsh/base";
import process from "process";
import { sanitizeFeedbackPii } from "../../../../../packages/shared/src/protocol/feedback";
import nshConfig from "../../../nsh.json";
import { uploadAttachment } from "../../api/cairn-client";
import {
  feedbackErrorMessageKey,
  fetchFeedbackLogsPreview,
  newFeedbackReportId,
  probeFeedbackAfterFailure,
  submitFeedbackToServer,
} from "../../api/feedback";
import type { ActiveView } from "../../api/types";
import { isReadyHostConfig } from "../../api/types";
import { t } from "../../i18n";
import { getRecentClientLogLines } from "../../lib/client-error-report";
import { platformSystemSummary } from "../../lib/platform";
import { RequestError } from "../../lib/request-error";
import { activeView, appReleaseChannel, getAppVersionInfo, hostConfig } from "../../store/app-store";
import { AppScroll } from "../../ui/app-scroll";
import { InlineErrorSlot } from "../../ui/feedback";
import { Icon } from "../../ui/icons";
import { Spinner } from "../../ui/loading";
import { MacButton } from "../../ui/primitives";
import { FormSheet, SheetButton } from "../../ui/settings-parts";
import { TEXT_SELECTION_CLASS } from "../../ui/surface-tokens";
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

type FeedbackStep = "compose" | "preview" | "settled";

export function FeedbackSheet() {
  const system = platformSystemSummary(process.arch);
  const version = getAppVersionInfo().version || nshConfig.version;
  const build = `${appReleaseChannel()} ${version}`;
  const route = () => `${screenNames[activeView().kind]} · Cairn ${build} · ${system}`;
  const step = signal<FeedbackStep>("compose");
  const draft = signal("");
  const busy = signal(false);
  const error = signal<string | null>(null);
  const outcome = signal<"sent" | "queued" | null>(null);
  const issueUrl = signal<string | null>(null);
  const attachments = signal<FeedbackAttachmentDraft[]>([]);
  const fileDropActive = signal(false);
  const previewLogs = signal("");
  const logsLoading = signal(false);
  let reportId = newFeedbackReportId();
  let lastAttemptedKey: string | null = null;
  let epoch = 0;
  let attachmentSeq = 0;

  const hasUploading = () => attachments().some((item) => item.uploading);
  const hasUploadError = () => attachments().some((item) => Boolean(item.error));
  const canPreview = () => draft().trim() !== "" && !busy();

  const loadLogsPreview = (runEpoch: number) => {
    const clientLines = getRecentClientLogLines()
      .map((line) => sanitizeFeedbackPii(line).trim())
      .filter(Boolean);
    const localText = clientLines.join("\n");
    previewLogs.set(localText);
    logsLoading.set(true);
    void fetchFeedbackLogsPreview()
      .then((serverLogs) => {
        if (runEpoch !== epoch) return;
        const merged = [serverLogs, localText].filter((part) => Boolean(part && part.trim())).join("\n\n");
        previewLogs.set(merged ? sanitizeFeedbackPii(merged).slice(-16_000) : "");
      })
      .finally(() => {
        if (runEpoch === epoch) logsLoading.set(false);
      });
  };

  effect(() => {
    if (!feedbackSheetOpen()) return;
    const runEpoch = epoch;
    untracked(() => loadLogsPreview(runEpoch));
  });

  const resetState = () => {
    epoch += 1;
    step.set("compose");
    draft.set("");
    busy.set(false);
    error.set(null);
    outcome.set(null);
    issueUrl.set(null);
    attachments.set([]);
    fileDropActive.set(false);
    previewLogs.set("");
    logsLoading.set(false);
    reportId = newFeedbackReportId();
    lastAttemptedKey = null;
  };

  const closeSheet = () => {
    resetState();
    feedbackSheetOpen.set(false);
  };

  const enterPreview = () => {
    if (untracked(step) !== "compose" || !untracked(canPreview)) return;
    error.set(null);
    step.set("preview");
  };

  const backToEdit = () => {
    if (untracked(busy)) return;
    error.set(null);
    step.set("compose");
  };

  const handleEscape = () => {
    if (untracked(step) === "preview" && !untracked(busy)) {
      backToEdit();
      return;
    }
    closeSheet();
  };

  const startAttachmentUpload = (localId: string, file: File, runEpoch: number) => {
    const host = untracked(hostConfig);
    if (!host || !isReadyHostConfig(host)) {
      attachments.update((prev) =>
        prev.map((item) =>
          item.localId === localId
            ? { ...item, uploading: false, error: t("feedback.errNetwork") }
            : item,
        ),
      );
      error.set(t("feedback.errNetwork"));
      return;
    }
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
                  error: undefined,
                }
              : item,
          ),
        );
      } catch {
        if (runEpoch !== epoch) return;
        attachments.update((prev) =>
          prev.map((item) =>
            item.localId === localId
              ? { ...item, uploading: false, error: t("feedback.errAttachmentUpload") }
              : item,
          ),
        );
        error.set(t("feedback.errAttachmentUpload"));
      }
    })();
  };

  const retryAttachment = (localId: string) => {
    if (untracked(busy)) return;
    const item = untracked(attachments).find((entry) => entry.localId === localId);
    if (!item?.file) return;
    const runEpoch = epoch;
    error.set(null);
    attachments.update((prev) =>
      prev.map((entry) =>
        entry.localId === localId ? { ...entry, uploading: true, error: undefined } : entry,
      ),
    );
    startAttachmentUpload(localId, item.file, runEpoch);
  };

  const attachFiles = (files: readonly File[]) => {
    if (files.length === 0 || untracked(busy) || untracked(step) !== "compose") return;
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
      attachments.update((prev) => [
        ...prev,
        {
          localId,
          fileName: file.name,
          mimeType: check.mimeType,
          sizeBytes: file.size,
          kind: check.kind,
          uploading: true,
          file,
        },
      ]);
      void createImagePreviewUri(file, check.mimeType).then((previewUri) => {
        if (runEpoch !== epoch || !previewUri) return;
        attachments.update((prev) =>
          prev.map((item) => (item.localId === localId ? { ...item, previewUri } : item)),
        );
      });
      startAttachmentUpload(localId, file, runEpoch);
    }
  };

  const removeAttachment = (localId: string) => {
    if (untracked(busy)) return;
    attachments.update((prev) => prev.filter((item) => item.localId !== localId));
    if (!untracked(attachments).some((item) => Boolean(item.error)) && untracked(error) === t("feedback.errAttachmentUpload")) {
      error.set(null);
    }
  };

  const handlePickFiles = async () => {
    if (untracked(busy) || untracked(step) !== "compose") return;
    try {
      const { files, tooLarge } = await pickFeedbackFiles();
      if (tooLarge) error.set(t("feedback.errAttachmentSize"));
      if (files.length > 0) attachFiles(files);
    } catch {
      error.set(t("feedback.errAttachmentUpload"));
    }
  };

  const handleDropUris = async (uris: readonly string[]) => {
    fileDropActive.set(false);
    if (untracked(busy) || untracked(step) !== "compose") return;
    const { files, errorKey } = await readDroppedFeedbackFiles(uris);
    if (errorKey) error.set(t(errorKey));
    if (files.length > 0) attachFiles(files);
  };

  effect(() => {
    if (!feedbackSheetOpen() || step() !== "compose") return;
    cleanup(
      keymap.bind("mod+v", () => {
        if (untracked(busy) || untracked(step) !== "compose") return;
        void readClipboardFeedbackImage().then((file) => {
          if (file) attachFiles([file]);
        });
      }),
    );
  });

  const submit = async () => {
    const message = untracked(draft).trim();
    if (
      !message ||
      untracked(busy) ||
      untracked(step) !== "preview" ||
      untracked(hasUploading) ||
      untracked(hasUploadError)
    ) {
      return;
    }
    const runEpoch = epoch;
    const screen = untracked(route);
    const logsText = untracked(previewLogs).trim();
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
        ...(logsText ? { clientLogs: logsText } : {}),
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
            probed.status === "sent" &&
              probed.issueUrl !== null &&
              probed.issueUrl.startsWith("https://")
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

  const renderFooter = () => {
    const current = step();
    if (current === "settled") {
      return (
        <View class="flex-row items-center justify-end gap-2 pt-2">
          <If when={Boolean(issueUrl())}>
            <View class="min-w-0 flex-1 flex-row items-center">
              <MacButton
                testID="feedback-view-issue"
                label={t("feedback.viewIssue")}
                onPress={() => {
                  const url = untracked(issueUrl);
                  if (url && url.startsWith("https://")) void openUrl(url);
                }}
              />
            </View>
          </If>
          <SheetButton
            testID="feedback-sheet-confirm"
            label={t("feedback.done")}
            primary
            keys={["↵"]}
            onPress={closeSheet}
          />
        </View>
      );
    }
    if (current === "preview") {
      return (
        <View class="flex-row items-center justify-end gap-2 pt-2">
          <SheetButton
            testID="feedback-sheet-cancel"
            label={busy() ? t("ui.settingsParts.cancel") : t("feedback.backToEdit")}
            onPress={() => {
              if (untracked(busy)) closeSheet();
              else backToEdit();
            }}
          />
          <SheetButton
            testID="feedback-sheet-confirm"
            label={error() ? t("feedback.retry") : t("feedback.submit")}
            primary
            keys={["↵"]}
            busy={busy() || hasUploading()}
            disabled={busy() || hasUploading() || hasUploadError()}
            onPress={() => void submit()}
          />
        </View>
      );
    }
    return (
      <View class="flex-row items-center justify-end gap-2 pt-2">
        <SheetButton
          testID="feedback-sheet-cancel"
          label={t("ui.settingsParts.cancel")}
          onPress={closeSheet}
        />
        <SheetButton
          testID="feedback-sheet-confirm"
          label={t("feedback.preview")}
          primary
          keys={["⌘", "↵"]}
          disabled={draft().trim() === "" || busy()}
          onPress={enterPreview}
        />
      </View>
    );
  };

  return (
    <FormSheet
      testID="feedback-sheet"
      open={feedbackSheetOpen()}
      icon={<Icon name="bug" size={18} tone="fg" />}
      title={step() === "preview" ? t("feedback.previewTitle") : t("feedback.title")}
      named
      width={480}
      closeOnBackdropPress={!busy()}
      ownFooter
      enterMode={step() === "compose" ? "multiline" : "ack"}
      onConfirm={() => {
        const cur = untracked(step);
        if (cur === "compose") enterPreview();
        else if (cur === "preview" && !untracked(busy)) void submit();
        else if (cur === "settled") closeSheet();
      }}
      onEscape={handleEscape}
      onClose={closeSheet}
    >
      <View class="h-[252px]">
        <If when={step() === "compose"}>
          <View
            testID="feedback-dropzone"
            style={{ borderCurve: "continuous" }}
            class={`h-full rounded-[13px] border ${
              fileDropActive()
                ? "border-accent bg-foreground/[0.04]"
                : "border-foreground/20 bg-field focus-within:border-foreground/40 focus-within:ring-1 focus-within:ring-foreground/40"
            }`}
            onFileDragEnter={() => {
              if (!untracked(busy) && untracked(step) === "compose") fileDropActive.set(true);
            }}
            onFileDragLeave={() => fileDropActive.set(false)}
            onFileDrop={(e) => void handleDropUris(e.uris)}
          >
            <Input
              testID="feedback-message"
              multiline
              autoFocus
              value={draft()}
              onChange={(e) => draft.set(e.value)}
              placeholder={t("feedback.messagePlaceholder")}
              class={`min-h-0 flex-1 px-3 pb-1 pt-2.5 text-[13px] leading-[19px] text-foreground ${TEXT_SELECTION_CLASS}`}
            />
            <FeedbackAttachmentsBar
              attachments={attachments()}
              fileDropActive={fileDropActive()}
              busy={busy()}
              onPick={() => void handlePickFiles()}
              onRemove={removeAttachment}
              onRetry={retryAttachment}
            />
          </View>
        </If>
        <If when={step() === "preview"}>
          <View testID="feedback-preview" class="h-full gap-2.5">
            <AppScroll class="min-h-0 flex-1">
              <View class="gap-2 pr-1">
                <View
                  style={{ borderCurve: "continuous" }}
                  class="rounded-[12px] bg-card px-3 py-2"
                >
                  <Text
                    testID="feedback-preview-message"
                    class="text-[13px] leading-[19px] text-foreground"
                  >
                    {draft().trim()}
                  </Text>
                </View>
                <If when={attachments().length > 0}>
                  <View testID="feedback-preview-attachments" class="flex-row flex-wrap gap-2">
                    <Each of={attachments()} key={(item) => item.localId}>
                      {(item) => (
                        <View
                          style={{ borderCurve: "continuous" }}
                          class={`flex-row items-center gap-2 rounded-[10px] border-[0.5px] bg-card p-1.5 pr-2.5 ${
                            item().error ? "border-status-error/50" : "border-hairline"
                          }`}
                        >
                          <View
                            style={{
                              width: 36,
                              height: 36,
                              borderRadius: 6,
                              borderCurve: "continuous",
                            }}
                            class="relative items-center justify-center overflow-hidden border-[0.5px] border-hairline bg-foreground/[0.06]"
                          >
                            <If when={Boolean(item().previewUri)}>
                              <Image
                                src={item().previewUri!}
                                style={{ width: 36, height: 36 }}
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
                                size={16}
                                tone="muted"
                              />
                            </If>
                            <If when={item().uploading}>
                              <View
                                testID={`feedback-preview-uploading-${item().localId}`}
                                style={{ position: "absolute", top: 0, left: 0, right: 0, bottom: 0 }}
                                class="items-center justify-center bg-background/60"
                              >
                                <Spinner size={14} />
                              </View>
                            </If>
                          </View>
                          <View class="min-w-0 gap-0.5">
                            <Text
                              class="max-w-[140px] text-[12px] text-foreground"
                              style={{ numberOfLines: 1, textOverflow: "ellipsis-middle" }}
                            >
                              {item().fileName}
                            </Text>
                            <If when={Boolean(item().error)}>
                              <Button
                                testID={`feedback-preview-retry-${item().localId}`}
                                disabled={busy()}
                                onPress={() => retryAttachment(item().localId)}
                                class="self-start"
                              >
                                <Text class="text-[11px] text-status-error">
                                  {t("feedback.uploadFailedRetry")}
                                </Text>
                              </Button>
                            </If>
                            <If when={!item().error}>
                              <Text class="text-[11px] text-muted-foreground">
                                {item().uploading
                                  ? t("feedback.uploading")
                                  : formatFeedbackAttachmentSize(item().sizeBytes)}
                              </Text>
                            </If>
                          </View>
                        </View>
                      )}
                    </Each>
                  </View>
                </If>
              </View>
            </AppScroll>
            <View class="shrink-0 gap-1.5">
              <View
                testID="feedback-preview-meta"
                class="flex-row items-center justify-between gap-2"
              >
                <Text class="shrink-0 text-[11px] font-medium text-foreground">
                  {t("feedback.logsTitle")}
                </Text>
                <Text
                  class="min-w-0 flex-1 text-right text-[11px] text-muted-foreground"
                  style={{ numberOfLines: 1, textOverflow: "ellipsis-middle" }}
                >
                  {route()}
                </Text>
              </View>
              <View
                testID="feedback-preview-logs"
                style={{ borderCurve: "continuous" }}
                class="h-[88px] overflow-hidden rounded-[10px] border-[0.5px] border-hairline bg-card/70 px-2.5 py-2"
              >
                <If when={logsLoading() && !previewLogs()}>
                  <View class="h-full flex-row items-center justify-center gap-1.5">
                    <Spinner size={12} />
                    <Text class="text-[11px] text-muted-foreground">
                      {t("feedback.logsLoading")}
                    </Text>
                  </View>
                </If>
                <If when={Boolean(previewLogs())}>
                  <AppScroll class="h-full">
                    <Text class={`font-mono text-[11px] leading-[15px] text-foreground/80 ${TEXT_SELECTION_CLASS}`}>
                      {previewLogs()}
                    </Text>
                  </AppScroll>
                </If>
                <If when={!logsLoading() && !previewLogs()}>
                  <View class="h-full items-center justify-center">
                    <Text class="text-[11px] text-muted-foreground">
                      {t("feedback.logsEmpty")}
                    </Text>
                  </View>
                </If>
              </View>
              <View
                testID="feedback-preview-logs-redacted"
                class="flex-row items-center gap-1"
              >
                <Icon name="shield" size={12} tone="muted" />
                <Text class="min-w-0 flex-1 text-[11px] text-muted-foreground" style={{ numberOfLines: 1 }}>
                  {t("feedback.logsRedactedNote")}
                </Text>
              </View>
            </View>
          </View>
        </If>
        <If when={step() === "settled"}>
          <View testID="feedback-settled" class="h-full items-center justify-center gap-2">
            <Icon name="check" size={24} tone="fg" />
            <Text class="text-[14px] font-medium text-foreground">
              {outcome() === "sent" ? t("feedback.sentTitle") : t("feedback.queuedTitle")}
            </Text>
            <Text class="text-center text-[12px] text-muted-foreground">
              {outcome() === "sent" ? t("feedback.sentBody") : t("feedback.queuedBody")}
            </Text>
          </View>
        </If>
      </View>
      <InlineErrorSlot
        testID="feedback-sheet-error"
        compact
        slotHeight={32}
        message={error()}
        onDismiss={() => error.set(null)}
        class="mt-2"
      />
      {renderFooter()}
    </FormSheet>
  );
}
