import { priorityFieldPayload } from './format.ts';

export interface GitHubIssue {
  number: number;
  html_url: string;
  state: string;
  state_reason?: string | null;
  body: string | null;
  labels: string[];
}

export class GitHubUpstreamError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'GitHubUpstreamError';
    this.status = status;
  }
}

function normalizeLabels(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item !== '') out.push(item);
    else if (item && typeof item === 'object' && 'name' in item) {
      const name = (item as { name?: unknown }).name;
      if (typeof name === 'string' && name !== '') out.push(name);
    }
  }
  return out;
}

function parseIssue(raw: unknown): GitHubIssue {
  const obj = raw as {
    number?: unknown;
    html_url?: unknown;
    state?: unknown;
    state_reason?: unknown;
    stateReason?: unknown;
    body?: unknown;
    labels?: unknown;
  };
  const rawReason = obj?.state_reason !== undefined ? obj.state_reason : obj?.stateReason;
  const stateReason = typeof rawReason === 'string' ? rawReason : rawReason === null ? null : undefined;
  return {
    number: typeof obj?.number === 'number' ? obj.number : 0,
    html_url: typeof obj?.html_url === 'string' ? obj.html_url : '',
    state: typeof obj?.state === 'string' ? obj.state : 'open',
    ...(stateReason !== undefined ? { state_reason: stateReason } : {}),
    body: typeof obj?.body === 'string' ? obj.body : null,
    labels: normalizeLabels(obj?.labels),
  };
}

export class GitHubClient {
  private readonly token: string;
  private readonly tokenProvider?: (() => Promise<string>) | undefined;
  private readonly repo: string;
  private readonly apiBase: string;
  private readonly timeoutMs: number;

  constructor(options: {
    token?: string | undefined;
    tokenProvider?: (() => Promise<string>) | undefined;
    repo: string;
    apiBase?: string | undefined;
    timeoutMs?: number;
  }) {
    this.token = options.token ?? '';
    this.tokenProvider = options.tokenProvider;
    this.repo = options.repo || 'cairn-workspace/cairn';
    this.apiBase = (options.apiBase || 'https://api.github.com').replace(/\/+$/, '');
    this.timeoutMs = options.timeoutMs ?? 12_000;
  }

  private async sendOnce(path: string, init: { method: string; body?: unknown }, token: string): Promise<Response> {
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      accept: 'application/vnd.github+json',
      'user-agent': 'cairn-feedback-relay',
    };
    if (init.body !== undefined) headers['content-type'] = 'application/json';
    return fetch(`${this.apiBase}${path}`, {
      method: init.method,
      headers,
      ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
  }

  private async request(path: string, init: { method: string; body?: unknown }): Promise<Response> {
    if (!this.tokenProvider) return this.sendOnce(path, init, this.token);
    const token = await this.tokenProvider();
    return this.sendOnce(path, init, token);
  }

  async createIssue(input: {
    title: string;
    body: string;
    labels: readonly string[];
  }): Promise<GitHubIssue> {
    const url = `/repos/${this.repo}/issues`;
    let res = await this.request(url, {
      method: 'POST',
      body: { title: input.title, body: input.body, labels: [...input.labels], type: 'Bug' },
    });
    if (res.status === 422 || res.status === 400) {
      const errText = await res.clone().text().catch(() => '');
      if (/type/i.test(errText)) {
        res = await this.request(url, {
          method: 'POST',
          body: { title: input.title, body: input.body, labels: [...input.labels] },
        });
      }
    }
    if (!res.ok) {
      throw new GitHubUpstreamError(res.status, `GitHub create issue failed (${res.status})`);
    }
    const issue = parseIssue(await res.json());
    await this.setPriorityBestEffort(issue.number);
    return issue;
  }

  async setPriorityBestEffort(issueNumber: number): Promise<void> {
    try {
      await this.request(`/repos/${this.repo}/issues/${issueNumber}/issue-field-values`, {
        method: 'POST',
        body: priorityFieldPayload(),
      });
    } catch {
      // Priority is best-effort metadata and never blocks feedback delivery.
    }
  }

  async getIssue(issueNumber: number): Promise<GitHubIssue | null> {
    const res = await this.request(`/repos/${this.repo}/issues/${issueNumber}`, { method: 'GET' });
    if (res.status === 404) return null;
    if (!res.ok) throw new GitHubUpstreamError(res.status, `GitHub get issue failed (${res.status})`);
    return parseIssue(await res.json());
  }

  async updateIssue(
    issueNumber: number,
    patch: { body?: string; state?: string; labels?: string[] },
  ): Promise<GitHubIssue> {
    const res = await this.request(`/repos/${this.repo}/issues/${issueNumber}`, {
      method: 'PATCH',
      body: patch,
    });
    if (!res.ok) throw new GitHubUpstreamError(res.status, `GitHub update issue failed (${res.status})`);
    return parseIssue(await res.json());
  }

  async addCommentBestEffort(issueNumber: number, body: string): Promise<boolean> {
    try {
      const res = await this.request(`/repos/${this.repo}/issues/${issueNumber}/comments`, {
        method: 'POST',
        body: { body },
      });
      return res.ok;
    } catch {
      return false;
    }
  }
}

export function unionLabelsPreserving(current: readonly string[], wanted: readonly string[]): string[] {
  const set = new Set<string>();
  for (const label of current) {
    if (label && label !== 'ready-for-agent' && label !== 'ready-to-merge') set.add(label);
  }
  for (const label of wanted) {
    if (label) set.add(label);
  }
  return [...set].sort((a, b) => a.localeCompare(b));
}
