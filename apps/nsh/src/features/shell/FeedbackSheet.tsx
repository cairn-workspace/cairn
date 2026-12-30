import { openUrl, platform, signal, Text, untracked, View } from "nsh";
import { Input } from "nsh/base";
import process from "process";
import nshConfig from "../../../nsh.json";
import type { ActiveView } from "../../api/types";
import { activeView, appReleaseChannel, getAppVersionInfo } from "../../store/app-store";
import {
  feedbackErrorMessageKey,
  newFeedbackReportId,
  probeFeedbackAfterFailure,
  submitFeedbackToServer,
} from "../../api/feedback";
import { RequestError } from "../../lib/request-error";
import { t } from "../../i18n";
import { SHEET_TEXTAREA } from "../../ui/fields";
import { Icon } from "../../ui/icons";
import { MacButton } from "../../ui/primitives";
import {
  FormSheet,
  SheetCard,
  SheetRow,
  ToggleSwitch,
} from "../../ui/settings-parts";

export const feedbackSheetOpen = signal(false);

const screenNames: Record<ActiveView["kind"], string> = {
  coordinator: "Coordinator",
  worker: "Worker",
  project: "Project",
};

export function FeedbackSheet() {
  const os = platform.os === "windows" ? "Windows" : platform.os === "macos" ? "macOS" : platform.os;
  const system = [os, platform.version === "0.0" ? "" : platform.version, process.arch]
    .filter(Boolean)
    .join(" ");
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
    const screen = untracked(route);
    const contentKey = JSON.stringify([message, includeLogsValue, screen]);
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
        route: screen,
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
      <View class="h-[180px] justify-center">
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
              class={`min-h-[112px] max-h-[200px] ${SHEET_TEXTAREA}`}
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
