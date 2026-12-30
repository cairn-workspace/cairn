import { cleanup, effect, keymap, openUrl, signal, Text, untracked, View } from "nsh";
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
import { SHEET_TEXTAREA } from "../../ui/fields";
import { Icon } from "../../ui/icons";
import { MacButton } from "../../ui/primitives";
import { FormSheet, SheetCard, SheetRow, ToggleSwitch } from "../../ui/settings-parts";
import { FeedbackAttachmentsBar } from "./FeedbackAttachmentsBar";
import {
  createImagePreviewUri,
  type FeedbackAttachmentDraft,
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

export function FeedbackSheet() {
  const system = platformSystemSummary(process.arch);
  const version = getAppVersionInfo().version || nshConfig.version;
  const build = `${appReleaseChannel()} ${version}`;
  const route = () => `${screenNames[activeView().kind]} · Cairn ${build} · ${system}`;
  const draft = signal("");
  const busy = signal(false);
  const error = signal<string | null>(null);
  const includeLogs = signal(true);
  const settled = signal(false);
  const outcome = signal<"sent" | "queued" | null>(null);
  const issueUrl = signal<string | null>(null);
  const attachments = signal<FeedbackAttachmentDraft[]>([]);
  const fileDropActive = signal(false);
  let reportId = newFeedbackReportId();
  let lastAttemptedKey: string | null = null;
  let epoch = 0;
  let attachmentSeq = 0;

  const hasUploading = () => attachments().some((item) => item.uploading);

  const resetState = () => {
    epoch += 1;
    draft.set("");
    busy.set(false);
    error.set(null);
    includeLogs.set(true);
    settled.set(false);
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
    if (files.length === 0 || untracked(busy) || untracked(settled)) return;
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
    if (untracked(busy) || untracked(settled)) return;
    attachments.update((prev) => prev.filter((item) => item.localId !== localId));
  };

  const handlePickFiles = async () => {
    if (untracked(busy) || untracked(settled)) return;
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
    if (untracked(busy) || untracked(settled)) return;
    const { files, errorKey } = await readDroppedFeedbackFiles(uris);
    if (errorKey) error.set(t(errorKey));
    if (files.length > 0) await attachFiles(files);
  };

  effect(() => {
    if (!feedbackSheetOpen() || settled()) return;
    const stop = keymap.bind("mod+v", () => {
      if (untracked(busy) || untracked(settled)) return;
      void readClipboardFeedbackImage().then((file) => {
        if (file) void attachFiles([file]);
      });
    });
    cleanup(stop);
  });

  const submit = async () => {
    const message = untracked(draft).trim();
    if (!message || untracked(busy) || untracked(settled) || untracked(hasUploading)) return;
    const runEpoch = epoch;
    const includeLogsValue = untracked(includeLogs);
    const screen = untracked(route);
    const readyAttachments = toFeedbackAttachmentPayload(untracked(attachments));
    const contentKey = JSON.stringify([message, includeLogsValue, screen, readyAttachments]);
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
        includeLogs: includeLogsValue,
        reportId,
        ...(readyAttachments.length > 0 ? { attachments: readyAttachments } : {}),
      });
      if (runEpoch !== epoch) return;
      settled.set(true);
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
          settled.set(true);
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

  return (
    <FormSheet
      testID="feedback-sheet"
      open={feedbackSheetOpen()}
      icon={<Icon name="bug" size={18} tone="fg" />}
      title={t("feedback.title")}
      named
      width={460}
      closeOnBackdropPress={!busy()}
      confirm={settled() ? t("feedback.done") : error() ? t("feedback.retry") : t("feedback.submit")}
      busy={busy()}
      disabled={settled() ? false : draft().trim() === "" || hasUploading()}
      error={error()}
      onDismissError={() => error.set(null)}
      settled={settled()}
      onConfirm={() => {
        if (untracked(settled)) closeSheet();
        else void submit();
      }}
      onClose={closeSheet}
      footer={
        settled() && issueUrl() ? (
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
        class="h-[236px] justify-center"
        onFileDragEnter={() => {
          if (!untracked(busy) && !untracked(settled)) fileDropActive.set(true);
        }}
        onFileDragLeave={() => fileDropActive.set(false)}
        onFileDrop={(e) => void handleDropUris(e.uris)}
      >
        {settled() ? (
          <View testID="feedback-settled" class="items-center gap-2">
            <Icon name="check" size={24} tone="fg" />
            <Text class="text-[14px] font-medium text-foreground">
              {outcome() === "sent" ? t("feedback.sentTitle") : t("feedback.queuedTitle")}
            </Text>
            <Text class="text-center text-[12px] text-muted-foreground">
              {outcome() === "sent" ? t("feedback.sentBody") : t("feedback.queuedBody")}
            </Text>
          </View>
        ) : (
          <View class="gap-3">
            <Input
              testID="feedback-message"
              multiline
              autoFocus
              value={draft()}
              onChange={(e) => draft.set(e.value)}
              placeholder={t("feedback.messagePlaceholder")}
              style={{ borderCurve: "continuous" }}
              class={`h-[96px] ${SHEET_TEXTAREA}`}
            />
            <FeedbackAttachmentsBar
              attachments={attachments()}
              fileDropActive={fileDropActive()}
              busy={busy()}
              onPick={() => void handlePickFiles()}
              onRemove={removeAttachment}
            />
            <Text class="text-[12px] text-muted-foreground">{route()}</Text>
            <SheetCard>
              <SheetRow label={t("feedback.includeLogs")}>
                <ToggleSwitch
                  testID="feedback-include-logs"
                  accessibilityLabel={t("feedback.includeLogs")}
                  checked={includeLogs()}
                  disabled={busy()}
                  onChange={(next) => includeLogs.set(next)}
                />
              </SheetRow>
            </SheetCard>
          </View>
        )}
      </View>
    </FormSheet>
  );
}
