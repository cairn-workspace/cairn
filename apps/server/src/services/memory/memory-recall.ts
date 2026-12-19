import type { Db } from '../../db/client.js';
import { listMemoryEntries } from './memory.js';

const _RECALL_MAX_ENTRIES = 4;
const _RECALL_MIN_TERMS = 2;
const _RECALL_MIN_SCORE = 0.15;
const SUPPRESS_MAX = 512;

const CJK_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u;
const RECALL_SEGMENT_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+|\p{Extended_Pictographic}|(?:(?![\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}])[\p{L}\p{N}])+/gu;

export function recallTerms(text: string): Set<string> {
  const terms = new Set<string>();
  const norm = text.normalize('NFKC').toLowerCase();
  for (const match of norm.matchAll(RECALL_SEGMENT_RE)) {
    const segment = match[0];
    if (CJK_RE.test(segment)) {
      const chars = Array.from(segment);
      if (chars.length === 1) {
        const only = chars[0];
        if (only !== undefined) terms.add(only);
      } else {
        for (let i = 1; i < chars.length; i += 1) {
          terms.add(`${chars[i - 1]}${chars[i]}`);
        }
      }
      continue;
    }
    terms.add(segment);
  }
  return terms;
}

interface Candidate {
  id: string;
  title: string;
  line: string;
  projectId: string | null;
  file: boolean;
}

function _recallCandidates(
  db: Db,
  scope: { agentId: string; teamId: string },
  listable: ReadonlySet<string>,
): Candidate[] {
  return listMemoryEntries(db, { agentId: scope.agentId, teamId: scope.teamId })
    .filter((row) => row.layer === 'core' || row.layer === 'searchable')
    .filter((row) => row.projectId === null || listable.has(row.projectId))
    .map((row) => ({
      id: row.id,
      title: row.title,
      line: row.content.split('\n', 1)[0] ?? '',
      projectId: row.projectId,
      file: row.layer === 'searchable',
    }))
    .filter((candidate) => candidate.line !== '');
}

function _scoreCandidate(queryTerms: ReadonlySet<string>, candidate: Candidate) {
  const titleTerms = recallTerms(candidate.title);
  const bodyTerms = recallTerms(candidate.line);
  let matched = 0;
  let titleHits = 0;
  for (const term of queryTerms) {
    if (bodyTerms.has(term) || titleTerms.has(term)) matched += 1;
    if (titleTerms.has(term)) titleHits += 1;
  }
  return {
    matched,
    score: (matched + titleHits) / Math.max(1, queryTerms.size),
  };
}

function _alreadyInjected(candidate: Candidate, injectedTexts: readonly string[]): boolean {
  const forms = [
    `${candidate.title}：${candidate.line}`,
    ...(candidate.file ? [`](${encodeURIComponent(candidate.title)})`] : []),
  ];
  return injectedTexts.some((text) => forms.some((form) => form !== '' && text.includes(form)));
}

const recalledByThread = new WeakMap<Db, Map<string, Set<string>>>();

function _recalledSet(db: Db, teamId: string, threadId: string): Set<string> {
  const key = `${teamId}${threadId}`;
  let map = recalledByThread.get(db);
  if (map === undefined) {
    map = new Map<string, Set<string>>();
    recalledByThread.set(db, map);
  }
  let set = map.get(key);
  if (set === undefined) {
    set = new Set();
    map.set(key, set);
  }
  return set;
}

function _markRecalled(set: Set<string>, ids: readonly string[]): void {
  for (const id of ids) {
    if (set.has(id)) set.delete(id);
    set.add(id);
  }
  while (set.size > SUPPRESS_MAX) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
}

function _scopeLabel(candidate: Candidate, projectNames: ReadonlyMap<string, string>): string {
  return candidate.projectId === null
    ? 'team'
    : `项目 · ${projectNames.get(candidate.projectId) ?? candidate.projectId}`;
}
