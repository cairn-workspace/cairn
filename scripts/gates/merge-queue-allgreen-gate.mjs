#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const RULESET_NAME = 'green-main';
export const REQUIRED_GROUPING_STRATEGY = 'ALLGREEN';

export function parseRepoArg(argv, envRepo = '') {
  const index = argv.indexOf('--repo');
  if (index !== -1 && argv[index + 1]) {
    return argv[index + 1].trim();
  }
  return envRepo.trim();
}

function fetchGreenMainRulesetViaGh({ repo }) {
  const listRaw = execFileSync('gh', ['api', '--paginate', `repos/${repo}/rulesets`], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const rulesets = JSON.parse(listRaw);
  const summary = Array.isArray(rulesets)
    ? rulesets.find((item) => item?.name === RULESET_NAME)
    : null;
  if (!summary?.id) {
    return null;
  }
  const detailRaw = execFileSync('gh', ['api', `repos/${repo}/rulesets/${summary.id}`], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  return JSON.parse(detailRaw);
}

export function evaluateMergeQueueAllGreen(ruleset) {
  if (!ruleset || ruleset.name !== RULESET_NAME) {
    return {
      ok: false,
      message: `FAIL: ruleset "${RULESET_NAME}" was not found`,
    };
  }
  if (ruleset.enforcement !== 'active') {
    return {
      ok: false,
      message: `FAIL: ruleset "${RULESET_NAME}" enforcement is "${ruleset.enforcement ?? 'unknown'}", expected "active"`,
    };
  }
  const mergeQueueRule = Array.isArray(ruleset.rules)
    ? ruleset.rules.find((rule) => rule?.type === 'merge_queue')
    : null;
  if (!mergeQueueRule) {
    return {
      ok: false,
      message: `FAIL: ruleset "${RULESET_NAME}" has no merge_queue rule`,
    };
  }
  const strategy = mergeQueueRule.parameters?.grouping_strategy ?? 'missing';
  if (strategy !== REQUIRED_GROUPING_STRATEGY) {
    return {
      ok: false,
      message: `FAIL: ruleset "${RULESET_NAME}" merge_queue grouping_strategy is "${strategy}", expected "${REQUIRED_GROUPING_STRATEGY}"`,
    };
  }
  return {
    ok: true,
    message: `PASS (${RULESET_NAME} merge_queue uses grouping_strategy=${REQUIRED_GROUPING_STRATEGY})`,
  };
}

export function runMergeQueueAllGreenGate({ repo, fetchRuleset = fetchGreenMainRulesetViaGh }) {
  if (!repo?.includes('/')) {
    return {
      ok: false,
      message: `FAIL: invalid or missing repository "${repo ?? ''}"`,
    };
  }
  const ruleset = fetchRuleset({ repo });
  return evaluateMergeQueueAllGreen(ruleset);
}

const isEntrypoint =
  process.argv[1] &&
  realpathSync(fileURLToPath(import.meta.url)) === realpathSync(resolve(process.argv[1]));

if (isEntrypoint) {
  const repo = parseRepoArg(process.argv.slice(2), process.env.GITHUB_REPOSITORY ?? '');
  const { ok, message } = runMergeQueueAllGreenGate({ repo });
  (ok ? console.log : console.error)(`[merge-queue-allgreen-gate] ${message}`);
  process.exit(ok ? 0 : 1);
}
