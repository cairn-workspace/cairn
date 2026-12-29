const GITHUB_PR_URL_RE =
  /https?:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)/gi;

export interface ParsedGithubPrUrl {
  owner: string;
  repo: string;
  prNumber: number;
  fullName: string;
  url: string;
}

export function parseGithubPrUrl(rawUrl: string | null | undefined): ParsedGithubPrUrl | null {
  if (typeof rawUrl !== 'string' || rawUrl.trim() === '') return null;
  GITHUB_PR_URL_RE.lastIndex = 0;
  const match = GITHUB_PR_URL_RE.exec(rawUrl);
  if (!match?.[1] || !match[2] || !match[3]) return null;
  const prNumber = Number.parseInt(match[3], 10);
  if (!Number.isInteger(prNumber) || prNumber <= 0) return null;
  const owner = match[1];
  const repo = match[2].replace(/\.git$/i, '');
  const fullName = `${owner}/${repo}`.toLowerCase();
  return {
    owner,
    repo,
    prNumber,
    fullName,
    url: `https://github.com/${owner}/${repo}/pull/${prNumber}`,
  };
}

export function findMatchingGithubPrUrl(
  text: string | null | undefined,
  expectedRepo: { owner: string; repo: string },
): ParsedGithubPrUrl | null {
  if (typeof text !== 'string' || text.trim() === '') return null;
  const expectedFull = `${expectedRepo.owner}/${expectedRepo.repo}`.toLowerCase();
  const re = new RegExp(GITHUB_PR_URL_RE.source, 'gi');
  let match: RegExpExecArray | null = re.exec(text);
  while (match !== null) {
    const parsed = parseGithubPrUrl(match[0]);
    if (parsed !== null && parsed.fullName === expectedFull) return parsed;
    match = re.exec(text);
  }
  return null;
}
