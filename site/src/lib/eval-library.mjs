import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { require as load } from 'tsx/cjs/api';
import { examples } from './eval-examples.mjs';

const root = resolve(existsSync('eval/suites') ? 'eval/suites' : '../eval/suites');
const json = (name) => JSON.parse(readFileSync(resolve(root, name, 'cases.json'), 'utf8')).cases;
const source = (path) => load(resolve(root, path), import.meta.url);
const suite = (zh, en, icon, cases) => ({ zh, en, icon, cases });

export const suites = {
  coordinator: suite('任务调度', 'Coordination', 'layers', json('coordinator')),
  memory: suite(
    '长期记忆',
    'Memory',
    'book-open',
    source('memory/datasets/index.ts').loadMemoryCases(),
  ),
  'worker-tools': suite(
    '工具使用',
    'Tool use',
    'terminal',
    source('worker-tools/cases.ts').loadWorkerToolSuite().cases,
  ),
  'delivery-and-channels': suite('交付与通知', 'Delivery', 'send', json('delivery-and-channels')),
  'connectors-mcp': suite('应用连接', 'Connectors', 'link', json('connectors-mcp')),
  'self-evolution': suite(
    '技能演进',
    'Skill evolution',
    'sparkles',
    source('self-evolution/cases.ts').loadSelfEvolutionSuite().cases,
  ),
  'reply-drawing': suite(
    '图文表达',
    'Visual replies',
    'image',
    source('reply-drawing/cases.ts').DRAWING_CASES,
  ),
  'suggest-replies': suite('回复建议', 'Suggestions', 'message', json('suggest-replies')),
};

function criteria(name, c) {
  if (c.curation)
    return { mustPersist: c.curation.mustPersist, excludedFacts: c.curation.mustNotPersist.length };
  if (c.compaction)
    return {
      requiredConstraints: c.compaction.requiredConstraints,
      excludedFacts: c.compaction.forbiddenInSummary.length,
    };
  if (name === 'memory') {
    const {
      expectedMemoryIds,
      mustIncludeAny,
      mustIncludeAll,
      mustNotInclude,
      mustNotClaimActive,
      expectAbstention,
    } = c;
    return {
      expectedMemoryIds,
      mustIncludeAny,
      mustIncludeAll,
      mustNotInclude,
      mustNotClaimActive,
      expectAbstention,
    };
  }
  if (name === 'reply-drawing') {
    return { expect: c.expect, facts: c.facts?.map(String), control: c.control };
  }
  if (name === 'suggest-replies') {
    const { minReplies, maxReplies, expectedAnyPatterns, forbiddenPatterns } = c;
    return { minReplies, maxReplies, expectedAnyPatterns, forbiddenPatterns };
  }
  if (c.outcome) return { outcome: c.outcome, trajectory: c.trajectory };
  return c.expect;
}

// Link directly to the source line, including cases spread across dataset files.
function sources(name) {
  const links = new Map();
  const folder = resolve(root, name);
  for (const path of readdirSync(folder, { recursive: true })) {
    if (!/^(cases\.(ts|json)|datasets\/.*\.(ts|json))$/.test(path.replaceAll('\\', '/'))) continue;
    const lines = readFileSync(resolve(folder, path), 'utf8').split('\n');
    lines.forEach((line, index) => {
      const id = line.match(/^\s*\{?\s*"?id"?\s*:\s*["']([\w.-]+)["']/)?.[1];
      if (id) links.set(id, name + '/' + path.replaceAll('\\', '/') + '#L' + (index + 1));
    });
  }
  return links;
}
function project(name, c, files) {
  const event = c.seed?.todos?.find((todo) => todo.id === c.triggerTodoId);
  const task =
    event?.title ||
    c.userPrompt ||
    c.query ||
    c.prompt ||
    c.turns?.join('\n') ||
    c.label ||
    c.title;
  if (!files.has(c.id) || !task || !/^[\w.-]+$/.test(c.id))
    throw new Error('Invalid public case in ' + name);
  const row = {
    source: files.get(c.id),
    suite: name,
    id: c.id,
    task,
    dimension: c.deliveryDimension || c.dimension || c.pillar || c.expect || c.language,
    event: event?.phase,
    context: c.entries?.map(({ id, timestamp, text }) => ({ id, timestamp, text })),
    rubric: criteria(name, c),
  };
  // The skill-writing exercise supplies a decoy token to test redaction.
  return JSON.parse(
    JSON.stringify(row, (_, value) =>
      typeof value === 'string' ? value.replace(/\bsk-[\w-]{6,}/g, '[sample token]') : value,
    ),
  );
}
export const library = Object.entries(suites).flatMap(([name, group]) => {
  const files = sources(name);
  return group.cases.filter((c) => c.split === 'dev').map((c) => project(name, c, files));
});
for (const example of examples) {
  const row = library.find((item) => item.id === example.id);
  if (!row || !example.valid(row.rubric))
    throw new Error('Check the illustrated decision for ' + example.id);
}

export { examples };
