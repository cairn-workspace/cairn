import { signal, Text, View } from "nsh";
import { Button } from "nsh/base";
import { formatCompactionSummaryMarkdown } from "../../../../../packages/shared/src/models/account-policy";
import type { CompactionRowContent, CompactionSummaryView } from "../../../../../packages/shared/src/protocol/message";
import { fetchCompactionSummary } from "../../api/cairn-client";
import { getLocale, t } from "../../i18n";
import { compactionHeadline } from "../../lib/format";
import { bootstrapData, currentConversationId, hostConfig, openSettings } from "../../store/app-store";
import { CopyButton } from "../../ui/copy-button";
import { QuietDetail, QuietLine } from "../../ui/event-divider";
import { InlineErrorSlot } from "../../ui/feedback";
import { LoadingLine } from "../../ui/loading";
import { Icon } from "../../ui/icons";
import { MarkdownBody } from "../../ui/markdown";
import { FILL } from "../../ui/surface-tokens";

export function SummaryMarkdownCard(props: {
  id: string;
  markdown: string;
  loading?: boolean;
  error?: string | null;
  onRetry?: () => void;
  emptyText?: string;
  footerLeft?: string | null;
  showViewUsage?: boolean;
}) {
  const showContentCard = () => Boolean(props.loading) || !props.error;
  return (
    <View testID={`summary-card-${props.id}`} class="w-full max-w-[620px] self-center">
      <InlineErrorSlot
        testID={`summary-error-${props.id}`}
        message={!props.loading ? props.error : null}
        onRetry={props.onRetry}
      />
      <If when={showContentCard()}>
        <QuietDetail>
          <View class="flex-row items-start justify-between gap-2">
            <View class="min-w-0 flex-1">
              <If when={Boolean(props.loading)}>
                <LoadingLine label={t("quotaRecap.compactionLoading")} />
              </If>
              <If when={!props.loading && !props.error && props.markdown.length > 0}>
                <MarkdownBody
                  testID={`summary-markdown-${props.id}`}
                  markdown={props.markdown}
                  compact
                  class="text-[13px] text-foreground"
                />
              </If>
              <If when={!props.loading && !props.error && props.markdown.length === 0}>
                <Text class="text-[13px] text-muted-foreground">
                  {props.emptyText ?? t("quotaRecap.compactionEmpty")}
                </Text>
              </If>
            </View>
            <If when={!props.loading && props.markdown.length > 0}>
              <View class="shrink-0">
                <CopyButton
                  testID={`summary-copy-${props.id}`}
                  label={t("quotaRecap.copySummaryText")}
                  copiedLabel={t("quotaRecap.copied")}
                  text={() => props.markdown}
                />
              </View>
            </If>
          </View>
          <If when={Boolean(props.footerLeft) || Boolean(props.showViewUsage)}>
            <View class="flex-row items-center justify-between gap-2 border-t-[0.5px] border-foreground/[0.07] pt-2">
              <Text
                testID={`summary-footer-left-${props.id}`}
                class="min-w-0 flex-1 text-[12px] text-muted-foreground"
                style={{ numberOfLines: 1, fontVariant: ["tabular-nums"] }}
              >
                {props.footerLeft ?? ""}
              </Text>
              <If when={Boolean(props.showViewUsage)}>
                <Button
                  testID={`recap-open-usage-${props.id}`}
                  onPress={() => openSettings("usage")}
                  class={`shrink-0 flex-row items-center gap-0.5 rounded-[6px] px-1.5 py-0.5 ${FILL.idle} active:bg-foreground/[0.14]`}
                >
                  <Text class="text-[13px] font-medium text-foreground">{t("quotaRecap.viewUsage")}</Text>
                  <Icon name="chevron-right" size={12} tone="muted" />
                </Button>
              </If>
            </View>
          </If>
        </QuietDetail>
      </If>
    </View>
  );
}

export function CompactionSummaryDivider(props: {
  id: string;
  notice: CompactionRowContent;
  disableRemoteFetch?: boolean;
}) {
  const loading = signal(false);
  const error = signal<string | null>(null);
  const loadedSummary = signal<CompactionSummaryView | null>(null);
  const fetched = signal(false);
  let reqSeq = 0;

  const inlineMarkdown = () => {
    const text = props.notice.summaryText?.trim();
    if (text) return text;
    if (props.notice.summary) return formatCompactionSummaryMarkdown(props.notice.summary, getLocale());
    return "";
  };

  const hasExpandable = () => !props.disableRemoteFetch || inlineMarkdown().length > 0;

  const markdown = () => {
    const inline = inlineMarkdown();
    if (inline.length > 0) return inline;
    const remote = loadedSummary();
    return remote ? formatCompactionSummaryMarkdown(remote, getLocale()) : "";
  };

  const footerLeft = () => {
    const count = loadedSummary()?.messageCount ?? props.notice.summary?.messageCount ?? props.notice.entries;
    return count > 0 ? t("quotaRecap.compactionMessagesCount", { count }) : null;
  };

  const loadRemote = async () => {
    if (props.disableRemoteFetch || fetched() || inlineMarkdown().length > 0) return;
    const host = hostConfig();
    const teamId = bootstrapData()?.teamId;
    const threadId = currentConversationId();
    if (!host || !teamId || !threadId) return;
    const seq = ++reqSeq;
    const targetMarkerId = props.id;
    fetched.set(true);
    loading.set(true);
    error.set(null);
    try {
      const res = await fetchCompactionSummary(host, teamId, threadId, targetMarkerId);
      if (seq !== reqSeq || currentConversationId() !== threadId || props.id !== targetMarkerId) return;
      loadedSummary.set(res.summary ?? null);
    } catch {
      if (seq !== reqSeq || currentConversationId() !== threadId || props.id !== targetMarkerId) return;
      error.set(t("quotaRecap.compactionLoadFailed"));
      fetched.set(false);
    } finally {
      if (seq === reqSeq) loading.set(false);
    }
  };

  return (
    <QuietLine
      testID={`compaction-divider-${props.id}`}
      labelTestID={`compaction-headline-${props.id}`}
      toggleTestID={`compaction-toggle-${props.id}`}
      label={compactionHeadline(props.notice)}
      hasDetail={hasExpandable()}
      onOpen={() => void loadRemote()}
      detail={() => (
        <SummaryMarkdownCard
          id={props.id}
          markdown={markdown()}
          loading={loading()}
          error={error()}
          onRetry={() => void loadRemote()}
          footerLeft={footerLeft()}
        />
      )}
    />
  );
}
