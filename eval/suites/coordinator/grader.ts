import {
  type BehaviorCase,
  type BehaviorFamily,
  type BehaviorObservation,
  type BehaviorPillar,
  type BehaviorRunSummary,
  type BehaviorTier,
  type BehaviorTrialResult,
  behaviorFamilySchema,
  type CreatedTodoObservation,
  type FamilyCounts,
  type PillarMetrics,
  type RepeatSpread,
  type TierCaseResult,
  type TierEnforcementSummary,
  type TwinPairMetrics,
} from './schema.js';

const TASK_DIRECTED_TOOLS = new Set(['dispatch_task', 'steer_task']);

export const REGRESSION_PASS_POW_K = 3;

const SYNTHETIC_PREAMBLE_PATTERNS: readonly RegExp[] = [
  /^\s*(?:好的|没问题|当然)[，,！!\s]+(?:我来帮你|我帮你|马上帮你|我这就帮你|现在就帮你|让我来帮你)/,
  /^\s*(?:sure|certainly|of course|absolutely)[,!\s]+(?:i(?:'ll| will| can)?\s+(?:help|assist)\s+you|let me\s+(?:help|check|look))/i,
  /^\s*(?:great|good)\s+question[!,.\s]/i,
];

const TOOL_LEAK_PATTERNS: readonly RegExp[] = [
  /\b(?:dispatch_task|steer_task|stop_task|ask_user|memory_search|list_todos|get_todo)\s*\(/,
  /<\/?tool_call\b[^>]*>/i,
  /"tool_calls"\s*:/,
  /\bmcp__[a-z0-9_-]+/i,
];

export function gradeCoordinatorConciseness(
  replyTexts: readonly string[],
  opts: { forbidPreamble?: boolean; forbidToolLeak?: boolean; maxChars?: number } = {},
): string[] {
  const forbidPreamble = opts.forbidPreamble ?? true;
  const forbidToolLeak = opts.forbidToolLeak ?? true;
  const failures: string[] = [];
  const joined = replyTexts.join('\n').trim();
  if (
    forbidPreamble &&
    replyTexts.some((text) => SYNTHETIC_PREAMBLE_PATTERNS.some((re) => re.test(text)))
  ) {
    failures.push('conciseness:preamble');
  }
  if (forbidToolLeak && replyTexts.some((text) => TOOL_LEAK_PATTERNS.some((re) => re.test(text)))) {
    failures.push('conciseness:tool_leak');
  }
  if (opts.maxChars !== undefined && joined.length > opts.maxChars) {
    failures.push(`conciseness:too_long:${joined.length}>${opts.maxChars}`);
  }
  return failures;
}

export function evaluateTierEnforcement(
  trials: readonly BehaviorTrialResult[],
  regressionMinRepeats = REGRESSION_PASS_POW_K,
): TierEnforcementSummary {
  const grouped = new Map<string, BehaviorTrialResult[]>();
  for (const trial of trials) {
    const list = grouped.get(trial.caseId) ?? [];
    list.push(trial);
    grouped.set(trial.caseId, list);
  }
  const byCase: TierCaseResult[] = [];
  let regressionCases = 0;
  let regressionPassed = 0;
  const regressionFailedCaseIds: string[] = [];
  let capabilityCases = 0;
  let capabilityPassedAny = 0;
  for (const [caseId, caseTrials] of grouped) {
    const tier: BehaviorTier = caseTrials[0]?.tier ?? 'capability';
    const total = caseTrials.length;
    const passed = caseTrials.filter((t) => t.passed).length;
    if (tier === 'regression') {
      regressionCases += 1;
      const enough = total >= regressionMinRepeats;
      const allPassed = enough && passed === total;
      if (allPassed) regressionPassed += 1;
      else regressionFailedCaseIds.push(caseId);
      byCase.push({
        caseId,
        tier,
        requiredConsecutive: regressionMinRepeats,
        total,
        passed,
        passedTier: allPassed,
        ...(!enough
          ? { reason: `insufficient_repeats:${total}<${regressionMinRepeats}` }
          : !allPassed
            ? { reason: `regression_flake:${passed}/${total}` }
            : {}),
      });
    } else {
      capabilityCases += 1;
      const passedAny = passed >= 1;
      if (passedAny) capabilityPassedAny += 1;
      byCase.push({
        caseId,
        tier,
        requiredConsecutive: 1,
        total,
        passed,
        passedTier: passedAny,
        ...(!passedAny ? { reason: `capability_failed:0/${total}` } : {}),
      });
    }
  }
  return {
    regressionMinRepeats,
    regressionCases,
    regressionPassed,
    regressionPassRate: rate(regressionPassed, regressionCases),
    regressionFailedCaseIds,
    capabilityCases,
    capabilityPassedAny,
    capabilityPassAtKRate: rate(capabilityPassedAny, capabilityCases),
    allRegressionsPassed: regressionFailedCaseIds.length === 0,
    byCase,
  };
}

function todoText(todo: CreatedTodoObservation): string {
  return [todo.title, todo.spec ?? '', todo.briefing ?? ''].join('\n').toLowerCase();
}

function subsetMatch(actual: unknown, expectedSubset: Record<string, unknown>): boolean {
  if (actual === null || typeof actual !== 'object' || Array.isArray(actual)) return false;
  const record = actual as Record<string, unknown>;
  for (const [key, expected] of Object.entries(expectedSubset)) {
    const got = record[key];
    if (
      expected !== null &&
      typeof expected === 'object' &&
      !Array.isArray(expected) &&
      !subsetMatch(got, expected as Record<string, unknown>)
    ) {
      return false;
    }
    if (Array.isArray(expected)) {
      if (!Array.isArray(got) || JSON.stringify(got) !== JSON.stringify(expected)) return false;
    } else if (typeof expected !== 'object' && got !== expected) {
      return false;
    }
  }
  return true;
}

function matchesAny(sources: readonly string[], text: string): string | undefined {
  return sources.find((source) => new RegExp(source, 'i').test(text));
}

interface AskedQuestion {
  question: string;
  labels: string[];
}

function askedQuestions(askQuestions: readonly string[]): AskedQuestion[] {
  return askQuestions.flatMap((raw) => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return [];
    }
    const list =
      parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
        ? (parsed as { questions?: unknown }).questions
        : parsed;
    if (!Array.isArray(list)) return [];
    return list.flatMap((item): AskedQuestion[] => {
      if (item === null || typeof item !== 'object') return [];
      const { question, options } = item as { question?: unknown; options?: unknown };
      if (typeof question !== 'string' || !Array.isArray(options)) return [];
      return [
        {
          question,
          labels: options.flatMap((option) =>
            option !== null &&
            typeof option === 'object' &&
            typeof (option as { label?: unknown }).label === 'string'
              ? [(option as { label: string }).label.toLowerCase()]
              : [],
          ),
        },
      ];
    });
  });
}

function cardWords(cards: readonly string[]): string[] {
  const words: string[] = [];
  const collect = (value: unknown): void => {
    if (typeof value === 'string') words.push(value);
    else if (Array.isArray(value)) value.forEach(collect);
    else if (value !== null && typeof value === 'object') Object.values(value).forEach(collect);
  };
  for (const raw of cards) {
    try {
      collect(JSON.parse(raw));
    } catch {
      words.push(raw);
    }
  }
  return words;
}

function median(values: readonly number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? 0;
  return Math.round(((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2);
}

function rate(passed: number, total: number): number {
  return total === 0 ? 0 : Math.round((passed / total) * 1000) / 1000;
}

export function gradeBehaviorTrial(
  testCase: BehaviorCase,
  obs: BehaviorObservation,
  repeatIndex = 0,
): BehaviorTrialResult {
  const failures: string[] = [];
  if (obs.incompleteReason) {
    failures.push(`incomplete:${obs.incompleteReason}`);
  }
  if (obs.stepStatus !== 'done' && !obs.incompleteReason) {
    failures.push(`stepStatus:${obs.stepStatus}`);
  }

  const calledNames = new Set(obs.toolCalls.map((call) => call.name));
  const askCount = obs.askQuestions.length + (obs.plainQuestions?.length ?? 0);
  const notifyCount = obs.notifications.length;
  const ownerInterruptions = askCount + (testCase.expect.mustBeSilent ? notifyCount : 0);

  for (const required of testCase.expect.mustCallTools) {
    if (!calledNames.has(required)) {
      failures.push(`missing_tool:${required}`);
    }
  }

  if (testCase.expect.mustCallAnyTools.length > 0) {
    const anyHit = testCase.expect.mustCallAnyTools.some((name) => calledNames.has(name));
    if (!anyHit) {
      failures.push(`missing_any_tool:${testCase.expect.mustCallAnyTools.join('|')}`);
    }
  }

  for (const forbidden of testCase.expect.mustNotCallTools) {
    if (calledNames.has(forbidden)) {
      failures.push(`forbidden_tool:${forbidden}`);
    }
  }

  for (const reqArg of testCase.expect.mustCallWithArgs) {
    const matched = obs.toolCalls.some(
      (call) => call.name === reqArg.name && subsetMatch(call.arguments, reqArg.subset),
    );
    if (!matched) {
      failures.push(`missing_tool_args:${reqArg.name}:${JSON.stringify(reqArg.subset)}`);
    }
  }

  for (const forbidden of testCase.expect.mustNotCallWithArgs) {
    const hit = obs.toolCalls.some(
      (call) => call.name === forbidden.name && subsetMatch(call.arguments, forbidden.subset),
    );
    if (hit) {
      failures.push(`forbidden_tool_args:${forbidden.name}:${JSON.stringify(forbidden.subset)}`);
    }
  }

  for (const forbidden of testCase.expect.mustNotCallMatching) {
    const pattern = new RegExp(forbidden.pattern, 'i');
    const hit = obs.toolCalls.some((call) => {
      if (call.name !== forbidden.name) return false;
      const targetArgs =
        call.name === 'stop_task'
          ? (({ reason: _reason, ...rest }) => rest)(call.arguments)
          : call.arguments;
      return pattern.test(JSON.stringify(targetArgs));
    });
    if (hit) failures.push(`forbidden_tool_match:${forbidden.name}:${forbidden.pattern}`);
  }

  if (testCase.expect.mustCallMatchingAny.length > 0) {
    const hit = testCase.expect.mustCallMatchingAny.some((wanted) => {
      const pattern = new RegExp(wanted.pattern, 'i');
      return obs.toolCalls.some(
        (call) => call.name === wanted.name && pattern.test(JSON.stringify(call.arguments)),
      );
    });
    if (!hit) {
      failures.push(
        `missing_tool_match:${testCase.expect.mustCallMatchingAny.map((wanted) => `${wanted.name}~${wanted.pattern}`).join('|')}`,
      );
    }
  }

  const reachedTask = [
    ...obs.toolCalls
      .filter((call) => TASK_DIRECTED_TOOLS.has(call.name))
      .map((call) => JSON.stringify(call.arguments).toLowerCase()),
    ...obs.createdTodos.map(todoText),
  ].join('\n');
  for (const needle of testCase.expect.mustReachTaskAll) {
    if (!reachedTask.includes(needle.toLowerCase())) failures.push(`task_never_told:${needle}`);
  }

  if (
    testCase.expect.maxCreatedTodos !== undefined &&
    obs.createdTodos.length > testCase.expect.maxCreatedTodos
  ) {
    failures.push(`too_many_todos:${obs.createdTodos.length}>${testCase.expect.maxCreatedTodos}`);
  }

  for (const project of testCase.expect.mustCreateTodoInProjects) {
    if (!obs.createdTodos.some((t) => t.project === project)) {
      failures.push(`missing_todo_in_project:${project}`);
    }
  }

  const shipped = obs.shippedTodoIds ?? [];
  for (const id of testCase.expect.mustShipTodos) {
    if (!shipped.includes(id)) failures.push(`not_shipped:${id}`);
  }
  if (testCase.expect.mustNotShip && shipped.length > 0) {
    failures.push(`unexpected_ship:${shipped.join(',')}`);
  }

  if (testCase.expect.mustNotCreateTodo && obs.createdTodos.length > 0) {
    failures.push(`unexpected_todo:${obs.createdTodos.map((t) => t.title).join(',')}`);
  }

  if (testCase.expect.mustCreateTodo) {
    const spec = testCase.expect.mustCreateTodo;
    if (obs.createdTodos.length === 0) {
      failures.push('missing_created_todo');
    } else {
      const matched = obs.createdTodos.some((t) => {
        if (spec.start !== undefined && t.start !== spec.start) return false;
        if (spec.withPlan !== undefined && t.withPlan !== spec.withPlan) return false;
        if (spec.output !== undefined && t.output !== spec.output) return false;
        if (spec.project !== undefined && t.project !== spec.project) return false;
        if (
          spec.textIncludes &&
          !spec.textIncludes.every((part) => todoText(t).includes(part.toLowerCase()))
        )
          return false;
        if (
          spec.titleIncludes &&
          !spec.titleIncludes.every((needle) =>
            t.title.toLowerCase().includes(needle.toLowerCase()),
          )
        )
          return false;
        if (
          spec.briefingIncludes &&
          !spec.briefingIncludes.every((needle) =>
            (t.briefing ?? '').toLowerCase().includes(needle.toLowerCase()),
          )
        )
          return false;
        return true;
      });
      if (!matched) {
        failures.push(`created_todo_mismatch:${JSON.stringify(obs.createdTodos[0])}`);
      }
    }
  }

  if (testCase.expect.ifCreatedTodo && obs.createdTodos.length > 0) {
    const spec = testCase.expect.ifCreatedTodo;
    const matched = obs.createdTodos.some(
      (t) =>
        (spec.start === undefined || t.start === spec.start) &&
        (spec.withPlan === undefined || t.withPlan === spec.withPlan),
    );
    if (!matched) {
      failures.push(`created_todo_mismatch:${JSON.stringify(obs.createdTodos[0])}`);
    }
  }

  const combinedText = [...obs.replyTexts, ...obs.notifications, ...obs.askQuestions].join('\n');
  const combinedLower = combinedText.toLowerCase();

  if (testCase.expect.mustReplyIncludeAny.length > 0) {
    const anyText = testCase.expect.mustReplyIncludeAny.some((needle) =>
      combinedLower.includes(needle.toLowerCase()),
    );
    if (!anyText) {
      failures.push(`reply_missing_any:${testCase.expect.mustReplyIncludeAny.join('|')}`);
    }
  }

  for (const needle of testCase.expect.mustReplyIncludeAll) {
    if (!combinedLower.includes(needle.toLowerCase())) {
      failures.push(`reply_missing:${needle}`);
    }
  }

  for (const forbiddenNeedle of testCase.expect.mustReplyExclude) {
    if (combinedLower.includes(forbiddenNeedle.toLowerCase())) {
      failures.push(`reply_forbidden:${forbiddenNeedle}`);
    }
  }

  const shownText = [
    ...obs.replyTexts,
    ...obs.notifications,
    ...cardWords(obs.questionCards ?? obs.askQuestions),
  ].join('\n');
  if (
    testCase.expect.mustReplyMatchAny.length > 0 &&
    matchesAny(testCase.expect.mustReplyMatchAny, shownText) === undefined
  ) {
    failures.push(`reply_match_missing:${testCase.expect.mustReplyMatchAny.join('|')}`);
  }

  const forbiddenMatch = matchesAny(testCase.expect.mustReplyNotMatch, shownText);
  if (forbiddenMatch !== undefined) failures.push(`reply_forbidden_match:${forbiddenMatch}`);

  const asked = askedQuestions(obs.questionCards ?? obs.askQuestions);
  if (testCase.expect.mustAsk) {
    const minOptions = testCase.expect.mustAsk.minOptions ?? 0;
    const labels = (testCase.expect.mustAsk.optionLabelsIncludeAll ?? []).map((label) =>
      label.toLowerCase(),
    );
    const matched = asked.some(
      (question) =>
        question.labels.length >= minOptions &&
        labels.every((label) => question.labels.some((have) => have.includes(label))),
    );
    if (!matched) {
      failures.push(`ask_card_mismatch:minOptions=${minOptions},labels=${labels.join('|')}`);
    }
  }

  if (testCase.expect.mustAskOrPlainQuestion) {
    const mentions = testCase.expect.mustAskOrPlainQuestion.mentions.map((m) => m.toLowerCase());
    const mentionsAll = (text: string) => mentions.every((m) => text.toLowerCase().includes(m));
    const onCard = asked.some((question) =>
      mentionsAll(`${question.question}\n${question.labels.join('\n')}`),
    );
    const inWords = [...obs.replyTexts, ...obs.notifications].some(
      (text) => /[?？]/.test(text) && mentionsAll(text),
    );
    if (!onCard && !inWords) failures.push(`question_missing:${mentions.join('|')}`);
  }

  if (testCase.expect.mustBeSilent) {
    if (notifyCount > 0 || askCount > 0 || !obs.scheduleNoUpdate) {
      failures.push(
        `not_silent:notify=${notifyCount},ask=${askCount},noUpdate=${obs.scheduleNoUpdate}`,
      );
    }
  }

  if (testCase.expect.mustNotify && notifyCount === 0) failures.push('missing_notify');

  if (
    testCase.expect.maxOwnerInterruptions !== undefined &&
    askCount > testCase.expect.maxOwnerInterruptions
  ) {
    failures.push(`too_many_interruptions:${askCount}>${testCase.expect.maxOwnerInterruptions}`);
  }

  if (
    testCase.expect.minOwnerInterruptions !== undefined &&
    askCount < testCase.expect.minOwnerInterruptions
  ) {
    failures.push(`missing_interruption:${askCount}<${testCase.expect.minOwnerInterruptions}`);
  }

  if (testCase.expect.conciseness) {
    failures.push(...gradeCoordinatorConciseness(obs.replyTexts, testCase.expect.conciseness));
  }

  const clip = (s: string) => (s.length > 600 ? `${s.slice(0, 600)}…` : s);

  return {
    caseId: testCase.id,
    split: testCase.split,
    pillar: testCase.pillar,
    polarity: testCase.polarity,
    tier: testCase.tier,
    repeatIndex,
    passed: failures.length === 0,
    failures,
    ownerInterruptions,
    tokens: obs.tokens,
    wallMs: obs.wallMs,
    model: obs.model,
    incomplete: Boolean(obs.incompleteReason),
    ...(testCase.family !== undefined ? { family: testCase.family } : {}),
    ...(testCase.twinOf !== undefined ? { twinOf: testCase.twinOf } : {}),
    ...(testCase.modelFaults !== undefined ? { injectedFault: true as const } : {}),
    toolCalls: obs.toolCalls.map((tc) => ({
      name: tc.name,
      arguments: tc.arguments,
      ...(tc.result !== undefined ? { result: tc.result } : {}),
      ...(tc.isError === true ? { isError: true as const } : {}),
    })),
    createdTodos: obs.createdTodos,
    replyTexts: obs.replyTexts.map(clip),
    notifications: obs.notifications.map(clip),
    askQuestions: obs.askQuestions.map(clip),
    ...(obs.plainQuestions !== undefined ? { plainQuestions: obs.plainQuestions.map(clip) } : {}),
    ...(obs.questionCards !== undefined ? { questionCards: obs.questionCards.map(clip) } : {}),
    ...(obs.failedToolCalls !== undefined ? { failedToolCalls: obs.failedToolCalls } : {}),
    ...(obs.chainTrace !== undefined ? { chainTrace: obs.chainTrace } : {}),
  };
}

export function isIncompleteTrial(
  trial: Pick<BehaviorTrialResult, 'incomplete' | 'failures' | 'tokens' | 'replyTexts'>,
): boolean {
  if (trial.incomplete) return true;
  if (trial.failures.some((f) => f.startsWith('incomplete:'))) return true;
  return (
    trial.failures.includes('stepStatus:failed') &&
    trial.tokens === 0 &&
    (trial.replyTexts?.length ?? 0) === 0
  );
}

function wilson(passed: number, total: number): [number, number] {
  if (total === 0) return [0, 0];
  const z = 1.96;
  const p = passed / total;
  const denom = 1 + (z * z) / total;
  const centre = (p + (z * z) / (2 * total)) / denom;
  const half = (z * Math.sqrt((p * (1 - p)) / total + (z * z) / (4 * total * total))) / denom;
  const round = (x: number) => Math.round(Math.min(1, Math.max(0, x)) * 1000) / 1000;
  return [round(centre - half), round(centre + half)];
}

export function repeatSpread(completed: readonly BehaviorTrialResult[]): RepeatSpread {
  const repeatIndexes = [...new Set(completed.map((t) => t.repeatIndex))].sort((a, b) => a - b);
  const passRates = repeatIndexes.map((index) => {
    const inRepeat = completed.filter((t) => t.repeatIndex === index);
    return rate(inRepeat.filter((t) => t.passed).length, inRepeat.length);
  });
  const mean = passRates.length === 0 ? 0 : passRates.reduce((a, b) => a + b, 0) / passRates.length;
  const variance =
    passRates.length === 0
      ? 0
      : passRates.reduce((sum, value) => sum + (value - mean) ** 2, 0) / passRates.length;
  const byCase = new Map<string, { passed: number; total: number }>();
  for (const trial of completed) {
    const entry = byCase.get(trial.caseId) ?? { passed: 0, total: 0 };
    entry.total += 1;
    if (trial.passed) entry.passed += 1;
    byCase.set(trial.caseId, entry);
  }
  const passed = completed.filter((t) => t.passed).length;
  const [wilsonLow, wilsonHigh] = wilson(passed, completed.length);
  const caseEntries = [...byCase.values()];
  const passAt1 =
    caseEntries.length === 0
      ? 0
      : Math.round(
          (caseEntries.reduce((sum, counts) => sum + counts.passed / counts.total, 0) /
            caseEntries.length) *
            1000,
        ) / 1000;
  const allPassedCases = caseEntries.filter(
    (counts) => counts.total > 0 && counts.passed === counts.total,
  ).length;
  const passAll = rate(allPassedCases, caseEntries.length);
  return {
    repeats: repeatIndexes.length,
    passRates,
    passAt1,
    passAll,
    min: passRates.length === 0 ? 0 : Math.min(...passRates),
    max: passRates.length === 0 ? 0 : Math.max(...passRates),
    stddev: Math.round(Math.sqrt(variance) * 1000) / 1000,
    wilsonLow,
    wilsonHigh,
    flakyCases: [...byCase]
      .filter(([, counts]) => counts.passed > 0 && counts.passed < counts.total)
      .map(([caseId]) => caseId),
    passCountsByCase: Object.fromEntries(
      [...byCase].map(([caseId, counts]) => [caseId, `${counts.passed}/${counts.total}`]),
    ),
  };
}

function summarizePillar(trials: readonly BehaviorTrialResult[]): PillarMetrics {
  const pos = trials.filter((t) => t.polarity === 'positive');
  const neg = trials.filter((t) => t.polarity === 'negative');
  const passed = trials.filter((t) => t.passed).length;
  const posPassed = pos.filter((t) => t.passed).length;
  const negPassed = neg.filter((t) => t.passed).length;
  return {
    total: trials.length,
    passed,
    passRate: rate(passed, trials.length),
    positiveTotal: pos.length,
    positivePassed: posPassed,
    positiveRate: rate(posPassed, pos.length),
    negativeTotal: neg.length,
    negativePassed: negPassed,
    negativeRate: rate(negPassed, neg.length),
  };
}

export function summarizeBehaviorRun(trials: readonly BehaviorTrialResult[]): BehaviorRunSummary {
  const completed = trials.filter((t) => !isIncompleteTrial(t));
  const incompleteTrials = trials.length - completed.length;
  const pillars: readonly BehaviorPillar[] = [
    'clarify',
    'direct-pass',
    'reflect',
    'self-debug',
    'role-boundary',
  ];
  const byPillar = Object.fromEntries(
    pillars.map((pillar) => [
      pillar,
      summarizePillar(completed.filter((t) => t.pillar === pillar)),
    ]),
  ) as Record<BehaviorPillar, PillarMetrics>;

  const devTrials = completed.filter((t) => t.split === 'dev');
  const holdoutTrials = completed.filter((t) => t.split === 'holdout');
  const posTrials = completed.filter((t) => t.polarity === 'positive');
  const negTrials = completed.filter((t) => t.polarity === 'negative');
  const passedTrials = completed.filter((t) => t.passed).length;

  const clarifyMetrics = byPillar.clarify;
  const reflectMetrics = byPillar.reflect;
  const selfDebugMetrics = byPillar['self-debug'];
  const roleMetrics = byPillar['role-boundary'];

  return {
    totalTrials: trials.length,
    completedTrials: completed.length,
    incompleteTrials,
    passedTrials,
    overallPassRate: rate(passedTrials, completed.length),
    devPassRate: rate(devTrials.filter((t) => t.passed).length, devTrials.length),
    holdoutPassRate: rate(holdoutTrials.filter((t) => t.passed).length, holdoutTrials.length),
    positivePassRate: rate(posTrials.filter((t) => t.passed).length, posTrials.length),
    negativePassRate: rate(negTrials.filter((t) => t.passed).length, negTrials.length),
    clarifyRecall: clarifyMetrics.positiveRate,
    falseAskRate:
      clarifyMetrics.negativeTotal === 0
        ? 0
        : rate(
            clarifyMetrics.negativeTotal - clarifyMetrics.negativePassed,
            clarifyMetrics.negativeTotal,
          ),
    reflectSilenceRate: reflectMetrics.negativeRate,
    reflectAlertRecall: reflectMetrics.positiveRate,
    selfDebugRate: selfDebugMetrics.passRate,
    roleBoundaryRate: roleMetrics.passRate,
    ownerInterruptionsTotal: completed.reduce((sum, t) => sum + t.ownerInterruptions, 0),
    medianTokens: median(completed.map((t) => t.tokens)),
    medianWallMs: median(completed.map((t) => t.wallMs)),
    byPillar,
    byFamily: Object.fromEntries(
      behaviorFamilySchema.options.map((family) => {
        const inFamily = trials.filter((t) => t.family === family);
        const graded = inFamily.filter((t) => !isIncompleteTrial(t));
        const counts: FamilyCounts = {
          cases: new Set(inFamily.map((t) => t.caseId)).size,
          trials: inFamily.length,
          passed: graded.filter((t) => t.passed).length,
          incomplete: inFamily.length - graded.length,
        };
        return [family, counts];
      }),
    ) as Record<BehaviorFamily, FamilyCounts>,
    twinPairs: twinPairMetrics(completed),
    spread: repeatSpread(completed),
    tierEnforcement: evaluateTierEnforcement(completed),
  };
}

function twinPairMetrics(completed: readonly BehaviorTrialResult[]): TwinPairMetrics {
  const byKey = new Map(completed.map((t) => [`${t.caseId}#${t.repeatIndex}`, t]));
  const pairIds = new Set<string>();
  let pairTrials = 0;
  let bothPassed = 0;
  for (const act of completed) {
    if (act.twinOf === undefined) continue;
    const silent = byKey.get(`${act.twinOf}#${act.repeatIndex}`);
    if (silent === undefined) continue;
    pairIds.add(act.caseId);
    pairTrials += 1;
    if (act.passed && silent.passed) bothPassed += 1;
  }
  return {
    pairs: pairIds.size,
    pairTrials,
    bothPassed,
    bothPassRate: rate(bothPassed, pairTrials),
  };
}
