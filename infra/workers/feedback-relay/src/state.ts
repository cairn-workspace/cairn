import {
  buildIssueBody,
  buildIssueTitle,
  buildReopenComment,
  buildStatsBlock,
  buildVariantComment,
  FEEDBACK_LABEL_DEFAULT,
  type AggregateSummary,
  type NormalizedFeedbackReport,
  platformKeyOf,
  REGRESSION_LABEL,
  replaceStatsBlock,
} from './format.ts';
import { GitHubClient, GitHubUpstreamError, unionLabelsPreserving } from './github.ts';
import { createGitHubAppTokenProvider } from './app-auth.ts';

export interface DoStorageLike {
  get<T = unknown>(key: string): Promise<T | undefined>;
  put(key: string, value: unknown): Promise<void>;
  put(entries: Record<string, unknown>): Promise<void>;
  list<T = unknown>(options: { prefix: string }): Promise<Map<string, T>>;
  getAlarm(): Promise<number | null>;
  setAlarm(scheduledTime: number): Promise<void>;
}

export interface DoStateLike {
  storage: DoStorageLike;
  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T>;
}

export interface DoNamespaceLike {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(input: string, init?: RequestInit): Promise<Response> };
}

export interface FeedbackEnvLike {
  GITHUB_TOKEN?: string | undefined;
  GITHUB_APP_ID?: string | undefined;
  GITHUB_APP_PRIVATE_KEY?: string | undefined;
  GITHUB_APP_INSTALLATION_ID?: string | undefined;
  GITHUB_REPO?: string | undefined;
  FEEDBACK_LABEL?: string | undefined;
  GITHUB_API_BASE?: string | undefined;
  FEEDBACK_STATE: DoNamespaceLike;
}

const STATS_DEBOUNCE_MS = 60_000;
const STATS_RETRY_BASE_MS = 60_000;
const STATS_RETRY_MAX_MS = 15 * 60_000;
const RATE_WINDOW_MS = 60_000;
export const FEEDBACK_RATE_LIMITS = {
  perKeyPerMinute: 12,
  globalPerMinute: 60,
  maxDistinctKeys: 500,
} as const;
const GLOBAL_RATE_LIMIT = FEEDBACK_RATE_LIMITS.globalPerMinute;
const PER_KEY_RATE_LIMIT = FEEDBACK_RATE_LIMITS.perKeyPerMinute;
const MAX_DISTINCT_IP_KEYS = FEEDBACK_RATE_LIMITS.maxDistinctKeys;

interface RateWindowState {
  windowStart: number;
  total: number;
  perKey: Record<string, number>;
}

interface StoredReceipt {
  issueNumber: number;
  issueUrl: string;
  aggregate?: string;
}

export class FeedbackState {
  private readonly state: DoStateLike;
  private readonly env: FeedbackEnvLike;
  private readonly now: () => number;

  constructor(state: DoStateLike, env: FeedbackEnvLike, now?: () => number) {
    this.state = state;
    this.env = env;
    this.now = now ?? (() => Date.now());
  }

  private github(): GitHubClient {
    const repo = this.env.GITHUB_REPO || 'cairn-workspace/cairn';
    const apiBase = this.env.GITHUB_API_BASE || 'https://api.github.com';
    if (this.env.GITHUB_APP_ID?.trim() && this.env.GITHUB_APP_PRIVATE_KEY?.trim()) {
      return new GitHubClient({
        tokenProvider: createGitHubAppTokenProvider({
          appId: this.env.GITHUB_APP_ID.trim(),
          privateKey: this.env.GITHUB_APP_PRIVATE_KEY,
          installationId: this.env.GITHUB_APP_INSTALLATION_ID,
          apiBase,
          repo,
        }),
        repo,
        apiBase: this.env.GITHUB_API_BASE,
      });
    }
    return new GitHubClient({
      token: this.env.GITHUB_TOKEN || '',
      repo,
      apiBase: this.env.GITHUB_API_BASE,
    });
  }

  private feedbackLabel(): string {
    const label = this.env.FEEDBACK_LABEL?.trim() || FEEDBACK_LABEL_DEFAULT;
    return label === 'ready-for-agent' ? FEEDBACK_LABEL_DEFAULT : label;
  }

  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (request.method === 'POST' && path === '/rate') return this.handleRate(request);
    if (request.method === 'POST' && path === '/report') return this.handleReportReceipt(request);
    if (request.method === 'POST' && path === '/aggregate') return this.handleAggregate(request);
    return Response.json({ error: 'Not found' }, { status: 404 });
  }

  private async handleRate(request: Request): Promise<Response> {
    const raw = (await request.json().catch(() => null)) as { keyHash?: unknown } | null;
    const keyHash = typeof raw?.keyHash === 'string' ? raw.keyHash.slice(0, 32) : '';
    if (keyHash === '') return Response.json({ ok: false, retryAfterSec: 60 }, { status: 200 });
    const result = await this.state.blockConcurrencyWhile(async () => {
      const now = this.now();
      const stored = await this.state.storage.get<RateWindowState>('rate');
      const current: RateWindowState =
        !stored || now - stored.windowStart >= RATE_WINDOW_MS
          ? { windowStart: now, total: 0, perKey: {} }
          : stored;
      const retryAfterSec = Math.max(1, Math.ceil((current.windowStart + RATE_WINDOW_MS - now) / 1000));
      if (
        current.total >= GLOBAL_RATE_LIMIT ||
        (current.perKey[keyHash] ?? 0) >= PER_KEY_RATE_LIMIT ||
        (!(keyHash in current.perKey) &&
          Object.keys(current.perKey).length >= MAX_DISTINCT_IP_KEYS)
      ) {
        return { ok: false as const, retryAfterSec };
      }
      current.total += 1;
      current.perKey[keyHash] = (current.perKey[keyHash] ?? 0) + 1;
      await this.state.storage.put('rate', current);
      return { ok: true as const, retryAfterSec };
    });
    return Response.json(result);
  }

  private async handleReportReceipt(request: Request): Promise<Response> {
    const report = (await request.json()) as NormalizedFeedbackReport;
    return this.state.blockConcurrencyWhile(async () => {
      const existing = await this.state.storage.get<StoredReceipt>('receipt');
      if (existing) {
        return Response.json({
          ok: true,
          id: `#${existing.issueNumber}`,
          issueNumber: existing.issueNumber,
          issueUrl: existing.issueUrl,
          deduplicated: true,
          ...(existing.aggregate ? { aggregate: existing.aggregate } : {}),
        });
      }
      const fpId = this.env.FEEDBACK_STATE.idFromName(`fp:${report.fingerprint}`);
      const fpStub = this.env.FEEDBACK_STATE.get(fpId);
      const aggRes = await fpStub.fetch('https://feedback.internal/aggregate', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(report),
      });
      if (!aggRes.ok) {
        const detail = await aggRes.text().catch(() => '');
        return new Response(detail || JSON.stringify({ error: 'Aggregation failed' }), {
          status: aggRes.status === 429 ? 429 : 502,
          headers: { 'content-type': 'application/json' },
        });
      }
      const outcome = (await aggRes.json()) as {
        issueNumber: number;
        issueUrl: string;
        aggregate?: string;
      };
      if (
        typeof outcome.issueNumber !== 'number' ||
        typeof outcome.issueUrl !== 'string' ||
        !outcome.issueUrl.startsWith('https://')
      ) {
        return Response.json({ error: 'Invalid aggregation outcome' }, { status: 502 });
      }
      try {
        await this.state.storage.put('receipt', {
          issueNumber: outcome.issueNumber,
          issueUrl: outcome.issueUrl,
          ...(outcome.aggregate === 'ignored-closed' ? { aggregate: 'ignored-closed' } : {}),
        });
      } catch {
        // Level 2 already recorded `seen:<reportId>`, so retrying with the same
        // reportId converges to the same issue without double-counting.
        return Response.json({ error: 'Receipt persistence failed; retry safely' }, { status: 503 });
      }
      const ignoredClosed = outcome.aggregate === 'ignored-closed';
      return Response.json(
        {
          ok: true,
          id: `#${outcome.issueNumber}`,
          issueNumber: outcome.issueNumber,
          issueUrl: outcome.issueUrl,
          deduplicated: false,
          ...(ignoredClosed ? { aggregate: 'ignored-closed' } : {}),
        },
        { status: ignoredClosed ? 200 : 201 },
      );
    });
  }

  private async scheduleStatsFlush(): Promise<void> {
    const target = this.now() + STATS_DEBOUNCE_MS;
    const existing = await this.state.storage.getAlarm();
    if (existing === null || existing > target) {
      await this.state.storage.setAlarm(target);
    }
  }

  private async handleAggregate(request: Request): Promise<Response> {
    const report = (await request.json()) as NormalizedFeedbackReport;
    const gh = this.github();
    const label = this.feedbackLabel();
    const platformKey = platformKeyOf(report);

    return this.state.blockConcurrencyWhile(async () => {
      const seenKey = `seen:${report.reportId}`;
      const seen = await this.state.storage.get<StoredReceipt>(seenKey);
      if (seen) {
        return Response.json({
          ok: true,
          issueNumber: seen.issueNumber,
          issueUrl: seen.issueUrl,
          duplicate: true,
          ...(seen.aggregate ? { aggregate: seen.aggregate } : {}),
        });
      }

      const agg = await this.state.storage.get<AggregateSummary>('agg');

      if (!agg) {
        const now = this.now();
        const draft: AggregateSummary = {
          issueNumber: 0,
          issueUrl: '',
          count: 1,
          platforms: { [platformKey]: 1 },
          firstSeenAt: now,
          lastSeenAt: now,
        };
        try {
          const issue = await gh.createIssue({
            title: buildIssueTitle(report),
            body: buildIssueBody(report, draft),
            labels: [label],
          });
          if (!issue.number || !issue.html_url) {
            return Response.json({ error: 'GitHub returned an incomplete issue' }, { status: 502 });
          }
          draft.issueNumber = issue.number;
          draft.issueUrl = issue.html_url;
          await this.state.storage.put({
            agg: draft,
            [seenKey]: { issueNumber: draft.issueNumber, issueUrl: draft.issueUrl },
          });
          return Response.json({
            ok: true,
            issueNumber: draft.issueNumber,
            issueUrl: draft.issueUrl,
            aggregate: 'created',
          });
        } catch (err) {
          const status = err instanceof GitHubUpstreamError ? err.status : 503;
          const retryable = status === 429 || status >= 500;
          return Response.json(
            { error: 'Upstream issue creation failed' },
            { status: retryable ? 503 : 502 },
          );
        }
      }

      try {
        const live = await gh.getIssue(agg.issueNumber);

        if (live === null) {
          // The previously tracked issue was deleted on GitHub; file a replacement once.
          const now = this.now();
          const fresh: AggregateSummary = {
            issueNumber: 0,
            issueUrl: '',
            count: 1,
            platforms: { [platformKey]: 1 },
            firstSeenAt: now,
            lastSeenAt: now,
          };
          const created = await gh.createIssue({
            title: buildIssueTitle(report),
            body: buildIssueBody(report, fresh),
            labels: [label],
          });
          fresh.issueNumber = created.number;
          fresh.issueUrl = created.html_url;
          await this.state.storage.put({
            agg: fresh,
            [seenKey]: { issueNumber: fresh.issueNumber, issueUrl: fresh.issueUrl },
          });
          return Response.json({
            ok: true,
            issueNumber: fresh.issueNumber,
            issueUrl: fresh.issueUrl,
            aggregate: 'replaced',
          });
        }

        if (live.state === 'closed') {
          if (live.state_reason === 'not_planned' || live.state_reason === 'duplicate') {
            await this.state.storage.put({
              [seenKey]: { issueNumber: agg.issueNumber, issueUrl: agg.issueUrl, aggregate: 'ignored-closed' },
            });
            return Response.json(
              {
                ok: true,
                issueNumber: agg.issueNumber,
                issueUrl: agg.issueUrl,
                aggregate: 'ignored-closed',
              },
              { status: 200 },
            );
          }
          const now = this.now();
          const next: AggregateSummary = {
            ...agg,
            count: agg.count + 1,
            platforms: {
              ...agg.platforms,
              [platformKey]: (agg.platforms[platformKey] ?? 0) + 1,
            },
            lastSeenAt: now,
          };
          const nextBody = replaceStatsBlock(live.body ?? '', buildStatsBlock(next));
          await gh.updateIssue(agg.issueNumber, {
            state: 'open',
            labels: unionLabelsPreserving(live.labels, [label, REGRESSION_LABEL]),
            body: nextBody,
          });
          await this.state.storage.put({
            agg: next,
            [seenKey]: { issueNumber: next.issueNumber, issueUrl: next.issueUrl },
          });
          await gh.addCommentBestEffort(
            next.issueNumber,
            buildReopenComment(platformKey, report, next),
          );
          await this.scheduleStatsFlush();
          return Response.json({
            ok: true,
            issueNumber: next.issueNumber,
            issueUrl: next.issueUrl,
            aggregate: 'reopened',
          });
        }

        const isNewVariant = !(platformKey in agg.platforms);
        const next: AggregateSummary = {
          ...agg,
          count: agg.count + 1,
          platforms: {
            ...agg.platforms,
            [platformKey]: (agg.platforms[platformKey] ?? 0) + 1,
          },
          lastSeenAt: this.now(),
        };
        await this.state.storage.put({
          agg: next,
          [seenKey]: { issueNumber: next.issueNumber, issueUrl: next.issueUrl },
        });
        await this.scheduleStatsFlush();
        if (isNewVariant) {
          await gh.addCommentBestEffort(
            next.issueNumber,
            buildVariantComment(platformKey, report),
          );
        }
        return Response.json({
          ok: true,
          issueNumber: next.issueNumber,
          issueUrl: next.issueUrl,
          aggregate: isNewVariant ? 'variant' : 'counted',
        });
      } catch {
        return Response.json({ error: 'Upstream issue lookup failed' }, { status: 503 });
      }
    });
  }

  async alarm(): Promise<void> {
    await this.state.blockConcurrencyWhile(async () => {
      const agg = await this.state.storage.get<AggregateSummary>('agg');
      if (!agg) return;
      const retryCount = (await this.state.storage.get<number>('statsRetry')) ?? 0;
      try {
        const live = await this.github().getIssue(agg.issueNumber);
        if (!live || live.state !== 'open') {
          await this.state.storage.put('statsRetry', 0);
          return;
        }
        const nextBody = replaceStatsBlock(live.body ?? '', buildStatsBlock(agg));
        if (nextBody !== live.body) {
          await this.github().updateIssue(agg.issueNumber, { body: nextBody });
        }
        await this.state.storage.put('statsRetry', 0);
      } catch {
        const nextRetry = retryCount + 1;
        await this.state.storage.put('statsRetry', nextRetry);
        const backoff = Math.min(STATS_RETRY_BASE_MS * 2 ** Math.min(nextRetry - 1, 5), STATS_RETRY_MAX_MS);
        await this.state.storage.setAlarm(this.now() + backoff);
      }
    });
  }
}
