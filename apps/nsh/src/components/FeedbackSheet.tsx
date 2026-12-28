import { openUrl, signal, Text, untracked, View } from "nsh";
import { Input } from "nsh/base";
import { newFeedbackReportId, submitFeedbackToServer } from "../api/feedback";
import { t } from "../i18n";
import { SHEET_TEXTAREA } from "../ui/fields";
import { Icon } from "../ui/icons";
import { MacButton } from "../ui/primitives";
import {
  FormSheet,
  SheetCard,
  SheetHeading,
  SheetRow,
  ToggleSwitch,
} from "../ui/settings-parts";

export const feedbackSheetOpen = signal(false);

export function FeedbackSheet() {
  const draft = signal("");
  const busy = signal(false);
  const error = signal<string | null>(null);
  const includeLogs = signal(true);
  const settled = signal(false);
  const outcome = signal<"sent" | "queued" | null>(null);
  const issueUrl = signal<string | null>(null);
  let reportId = newFeedbackReportId();
  let lastAttemptedKey: string | null = null;
  let epoch = 0;

  const resetState = () => {
    epoch += 1;
    draft.set("");
    busy.set(false);
    error.set(null);
    includeLogs.set(true);
    settled.set(false);
    outcome.set(null);
    issueUrl.set(null);
    reportId = newFeedbackReportId();
    lastAttemptedKey = null;
  };

  const closeSheet = () => {
    resetState();
    feedbackSheetOpen.set(false);
  };

  const submit = async () => {
    const message = untracked(draft).trim();
    if (!message || untracked(busy) || untracked(settled)) return;
    const runEpoch = epoch;
    const includeLogsValue = untracked(includeLogs);
    const contentKey = `${message}\n${includeLogsValue ? "1" : "0"}`;
    if (contentKey !== lastAttemptedKey) {
      // Same draft retries with the same reportId; an edited draft gets a fresh idempotency key.
      if (lastAttemptedKey !== null) reportId = newFeedbackReportId();
      lastAttemptedKey = contentKey;
    }
    error.set(null);
    busy.set(true);
    try {
      const res = await submitFeedbackToServer({
        message,
        includeLogs: includeLogsValue,
        reportId,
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
      error.set(
        err instanceof Error && err.message.trim() !== ""
          ? err.message
          : t("feedback.failedGeneric"),
      );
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
      confirm={
        settled() ? t("feedback.done") : error() ? t("feedback.retry") : t("feedback.submit")
      }
      busy={busy()}
      disabled={settled() ? false : draft().trim() === ""}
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
      {settled() ? (
        <View testID="feedback-settled" class="items-center gap-2 py-6">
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
            class={`min-h-[112px] max-h-[200px] ${SHEET_TEXTAREA}`}
          />
          <SheetCard>
            <SheetRow label={t("feedback.includeLogs")} hint={t("feedback.includeLogsHint")}>
              <ToggleSwitch
                testID="feedback-include-logs"
                accessibilityLabel={t("feedback.includeLogs")}
                checked={includeLogs()}
                disabled={busy()}
                onChange={(next) => includeLogs.set(next)}
              />
            </SheetRow>
          </SheetCard>
          <SheetHeading label={t("feedback.privacyNote")} />
        </View>
      )}
    </FormSheet>
  );
}
