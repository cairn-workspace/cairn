/**
 * Standalone offline snapshot re-judge CLI.
 * Re-judges saved session snapshots with gemini-decision-2 without booting a Cairn server,
 * runner, or candidate model.
 *
 *   pnpm exec tsx eval/golden/judge-snapshots.mts [--dir <snapshots-dir>] [--out <json>] [--dry-run] [G01 ...]
 */
import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import {
  extractTurnsFromSnapshot,
  GEMINI_KEY_PATH,
  type Judgement,
  judgeTurn,
  loadGeminiKeyPool,
} from './judge.mts';

const REPO = process.env.EVAL_REPO_DIR || join(import.meta.dirname, '../..');
const DEFAULT_DIR = process.env.EVAL_SESSIONS_DIR || join(REPO, 'site/public/eval-sessions');
const DEFAULT_OUT =
  process.env.EVAL_JUDGE_OUT_PATH || join(tmpdir(), 'cairn-golden-snapshot-judgements.json');

export interface SnapshotJudgeOptions {
  readonly dir: string;
  readonly outPath: string;
  readonly dryRun: boolean;
  readonly caseIds: readonly string[];
}

export function parseSnapshotJudgeArgs(argv: readonly string[]): SnapshotJudgeOptions {
  let dir = DEFAULT_DIR;
  let outPath = DEFAULT_OUT;
  let dryRun = false;
  const caseIds: string[] = [];
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === '--dir' && argv[i + 1]) {
      dir = argv[++i]!;
    } else if (arg === '--out' && argv[i + 1]) {
      outPath = argv[++i]!;
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (!arg.startsWith('--')) {
      caseIds.push(arg.toUpperCase());
    }
  }
  return { dir, outPath, dryRun, caseIds };
}

function writeJsonAtomic(filePath: string, data: unknown): void {
  const tmp = `${filePath}.tmp.${process.pid}.${Math.random().toString(36).slice(2, 8)}`;
  writeFileSync(tmp, JSON.stringify(data, null, 2));
  renameSync(tmp, filePath);
}

export async function judgeSnapshotDirectory(
  opts: SnapshotJudgeOptions,
): Promise<Record<string, { turns: number; judged: Array<Judgement | null> }>> {
  if (!existsSync(opts.dir)) {
    throw new Error(`Snapshot directory does not exist: ${opts.dir}`);
  }
  const keys = opts.dryRun ? [] : loadGeminiKeyPool(GEMINI_KEY_PATH);
  if (!opts.dryRun && keys.length === 0) {
    throw new Error(`Put one or more Gemini API keys in ${GEMINI_KEY_PATH}`);
  }
  const files = readdirSync(opts.dir)
    .filter((f) => f.endsWith('.json') && f !== 'index.json')
    .sort();
  const wanted = new Set(opts.caseIds);
  const selected = files.filter((f) => {
    const id = basename(f, '.json').toUpperCase();
    return wanted.size === 0 || wanted.has(id);
  });
  if (selected.length === 0) {
    throw new Error(`No matching snapshot JSON files in ${opts.dir}`);
  }

  const results: Record<string, { turns: number; judged: Array<Judgement | null> }> = {};
  for (const file of selected) {
    const id = basename(file, '.json');
    const raw = JSON.parse(readFileSync(join(opts.dir, file), 'utf8')) as Record<string, unknown>;
    const turns = extractTurnsFromSnapshot(raw);
    const judged: Array<Judgement | null> = [];
    for (const turn of turns) {
      if (opts.dryRun || turn.assistantReply.trim() === '') {
        judged.push(null);
      } else {
        judged.push(await judgeTurn(turn, { keys }));
      }
    }
    results[id] = { turns: turns.length, judged };
    console.log(
      `[judge-snapshots] ${id}: turns=${turns.length} ${opts.dryRun ? '(dry-run)' : JSON.stringify(judged)}`,
    );
  }
  writeJsonAtomic(opts.outPath, {
    judgedAt: new Date().toISOString(),
    dir: opts.dir,
    keyPoolSize: keys.length,
    dryRun: opts.dryRun,
    results,
  });
  return results;
}

if (process.argv[1] !== undefined && realpathSync(process.argv[1]) === import.meta.filename) {
  judgeSnapshotDirectory(parseSnapshotJudgeArgs(process.argv.slice(2))).catch((err) => {
    console.error('SNAPSHOT JUDGE FAILED:', err);
    process.exit(1);
  });
}
