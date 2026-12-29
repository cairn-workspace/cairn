import type { CompactionSummary, CompactionSummaryView } from '../protocol/message.js';
import {
  type AccountRoutingMode,
  DEFAULT_ACCOUNT_ROUTING_MODE,
  normalizeAccountRoutingMode,
} from './account-weight.js';
import {
  type AccountSwitchedContent,
  accountVendorSignsInOncePerRunner,
  type QuotaUsageRecap,
} from './runner-accounts.js';

export type MultiAccountPolicyDisabledReason = 'single_os_login' | 'needs_more_accounts';

export interface MultiAccountPolicySlotInput {
  readonly accounts: readonly unknown[];
  readonly routingMode?: AccountRoutingMode | undefined;
}

export interface MultiAccountPolicyState {
  readonly mode: AccountRoutingMode;
  readonly disabled: boolean;
  readonly disabledReason: MultiAccountPolicyDisabledReason | null;
  readonly accountCount: number;
}

export function resolveMultiAccountPolicyState(input: {
  readonly vendor: string;
  readonly slots: readonly MultiAccountPolicySlotInput[];
  readonly automaticSwitching?: boolean | null | undefined;
}): MultiAccountPolicyState {
  let accountCount = 0;
  let maxOnOneHost = 0;
  let explicitMode: AccountRoutingMode | undefined;
  for (const slot of input.slots) {
    const count = slot.accounts.length;
    accountCount += count;
    if (count > maxOnOneHost) maxOnOneHost = count;
    if (explicitMode === undefined && slot.routingMode !== undefined) {
      explicitMode = normalizeAccountRoutingMode(slot.routingMode);
    }
  }
  const fallbackMode: AccountRoutingMode =
    input.automaticSwitching === false ? 'manual' : DEFAULT_ACCOUNT_ROUTING_MODE;
  const resolvedMode = explicitMode ?? fallbackMode;

  if (accountVendorSignsInOncePerRunner(input.vendor)) {
    return {
      mode: 'manual',
      disabled: true,
      disabledReason: 'single_os_login',
      accountCount,
    };
  }
  if (maxOnOneHost < 2 && accountCount < 2) {
    return {
      mode: resolvedMode,
      disabled: true,
      disabledReason: 'needs_more_accounts',
      accountCount,
    };
  }
  return {
    mode: resolvedMode,
    disabled: false,
    disabledReason: null,
    accountCount,
  };
}

function compactTokenCount(tokens: number): string {
  if (!Number.isFinite(tokens) || tokens <= 0) return '0';
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  if (tokens >= 1_000) return `${(tokens / 1_000).toFixed(1).replace(/\.0$/, '')}k`;
  return String(Math.round(tokens));
}

export function formatCompactionSummaryMarkdown(
  summary: CompactionSummary | CompactionSummaryView,
  locale: 'zh-CN' | 'en-US' = 'zh-CN',
): string {
  const isZh = locale === 'zh-CN';
  const sections: string[] = [];
  const lead = summary.lead.trim();
  if (lead.length > 0) sections.push(lead);

  if (summary.decisions.length > 0) {
    const heading = isZh ? '### 关键结论' : '### Decisions';
    sections.push(`${heading}\n${summary.decisions.map((item) => `- ${item}`).join('\n')}`);
  }

  if (summary.tasks.length > 0) {
    const heading = isZh ? '### 相关任务' : '### Tasks';
    const lines = summary.tasks.map((task) => {
      const note = task.note?.trim() ? ` — ${task.note.trim()}` : '';
      return `- ${task.title}${note}`;
    });
    sections.push(`${heading}\n${lines.join('\n')}`);
  }

  if (summary.pending.length > 0) {
    const heading = isZh ? '### 待办与未决' : '### Pending';
    sections.push(`${heading}\n${summary.pending.map((item) => `- ${item}`).join('\n')}`);
  }

  if (summary.narrative.length > 0) {
    const lines = summary.narrative.map((item) =>
      item.label?.trim() ? `- **${item.label.trim()}**：${item.text}` : `- ${item.text}`,
    );
    sections.push(lines.join('\n'));
  }

  return sections.join('\n\n').trim();
}

export function formatAccountSwitchSummaryMarkdown(
  notice: Pick<AccountSwitchedContent, 'summary' | 'limitedModel' | 'limitReason'> & {
    readonly recap?: QuotaUsageRecap | undefined;
  },
  locale: 'zh-CN' | 'en-US' = 'zh-CN',
): string {
  const explicit = notice.summary?.trim();
  if (explicit && explicit.length > 0) return explicit;

  const isZh = locale === 'zh-CN';
  const lines: string[] = [];
  if (notice.limitedModel?.trim()) {
    lines.push(
      isZh
        ? `**触发模型**：\`${notice.limitedModel.trim()}\``
        : `**Limited model**: \`${notice.limitedModel.trim()}\``,
    );
  }
  if (notice.limitReason?.trim()) {
    lines.push(
      isZh
        ? `**切换原因**：${notice.limitReason.trim()}`
        : `**Reason**: ${notice.limitReason.trim()}`,
    );
  }
  const recap = notice.recap;
  if (recap && recap.topConsumers.length > 0) {
    const heading = isZh ? '### 本轮主要消耗' : '### Top usage';
    const items = recap.topConsumers.map((item) =>
      isZh
        ? `- ${item.title}：${compactTokenCount(item.totalTokens)}（${item.sharePercent}%）`
        : `- ${item.title}: ${compactTokenCount(item.totalTokens)} (${item.sharePercent}%)`,
    );
    lines.push(`${heading}\n${items.join('\n')}`);
  }
  return lines.join('\n\n').trim();
}
