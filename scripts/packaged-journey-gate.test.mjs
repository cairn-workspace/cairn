import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import test from 'node:test';
import { evaluate } from './packaged-journey-gate.mjs';

const REGISTRY = '.agents/skills/verify-cairn/packaged-journeys.json';
const BASELINE = '.agents/skills/verify-cairn/packaged-journey-baseline.json';
const FEATURE_MAP = '.agents/skills/verify-cairn/feature-map.json';
const WALK = 'scripts/journeys/probe.mjs';
const RUNNER = 'node scripts/packaged-journey.mjs';

const FEATURES = [
  { id: 'providers', name: 'Providers', status: 'shipped', reach: ['click testid:add-provider'] },
  {
    id: 'step-claim',
    name: 'Machine work protocol',
    status: 'shipped',
    reach: ['settings machines'],
  },
  { id: 'later', name: 'Later', status: 'planned', reach: [] },
];

const HOLLOW_WALK = `import assert from 'node:assert/strict';
const STEP_CLAIM_FEATURE = 'step-claim';
export default async function providersAndRouting({ window }) {
  await window.getByTestId('machines-button').click();
  await window.goto(new URL('/app/settings/machines', window.url()).toString());
  await window.getByTestId('machines-scroll').waitFor({ timeout: 15_000 });
  assert.equal(typeof STEP_CLAIM_FEATURE, 'string');
}
`;
const REAL_WALK = `export default async ({ window }) => {
  await window.getByTestId('add-provider').click();
  await window.getByTestId('provider-form').waitFor();
};
`;

function run({
  walk,
  claims = [],
  baseline,
  previousBaseline = null,
  features = FEATURES,
  ci = RUNNER,
  strayWalks = [],
  modes = ['local-server', 'remote-server', 'browser'],
}) {
  const journeys = walk === undefined ? {} : { probe: { features: claims, modes } };
  const files = {
    [FEATURE_MAP]: JSON.stringify({ features }),
    [REGISTRY]: JSON.stringify({ journeys }),
    [BASELINE]: JSON.stringify({ features: baseline }),
    [WALK]: walk ?? null,
    '.github/workflows/ci.yml': ci,
  };
  const walkFiles = [...(walk === undefined ? [] : ['probe.mjs']), ...strayWalks];
  return evaluate({
    read: (path) => files[path] ?? null,
    walkFiles,
    previousBaseline,
  }).errors.join('\n');
}

test('the checked-in registry and baseline pass', () => {
  const read = (path) => (existsSync(path) ? readFileSync(path, 'utf8') : null);
  const walkFiles = readdirSync('scripts/journeys');
  assert.deepEqual(evaluate({ read, walkFiles }).errors, []);
});

test('ci that stops walking the journeys before landing is refused', () => {
  assert.match(
    run({ baseline: ['providers', 'step-claim'], ci: 'name: ci' }),
    /ci\.yml does not run scripts\/packaged-journey\.mjs/,
  );
});

test('features on the baseline do not block, and planned ones need nothing', () => {
  assert.equal(run({ baseline: ['providers', 'step-claim'] }), '');
});

test('a feature off the baseline needs a walk in both modes', () => {
  assert.match(
    run({ baseline: ['step-claim'] }),
    /^providers \(Providers\) is not on the baseline .* local-server and remote-server$/,
  );
});

test('the baseline only shrinks, so a new feature cannot be added to it', () => {
  assert.match(
    run({ baseline: ['providers', 'step-claim'], previousBaseline: ['step-claim'] }),
    /providers was added; the list only shrinks/,
  );
});

test('a walked feature comes off the baseline', () => {
  assert.match(
    run({ walk: REAL_WALK, claims: ['providers'], baseline: ['providers', 'step-claim'] }),
    /remove providers; it now has a journey/,
  );
  assert.equal(run({ walk: REAL_WALK, claims: ['providers'], baseline: ['step-claim'] }), '');
});

test('the hollow walk, a feature name asserted to be a string, is refused and covers nothing', () => {
  const errors = run({ walk: HOLLOW_WALK, claims: ['step-claim'], baseline: ['providers'] });
  assert.match(errors, /claims step-claim, whose feature-map row has no testid reach step/);
  assert.match(errors, /step-claim \(Machine work protocol\) is not on the baseline/);
});

test('naming a test id in a string does not drive it', () => {
  const walk = `export default async ({ window }) => { await window.reload(); assert.ok('add-provider'); };`;
  assert.match(
    run({ walk, claims: ['providers'], baseline: ['step-claim'] }),
    /drives none of its test ids/,
  );
});

test('a walk with no UI action and no assertion is refused', () => {
  const walk = `export default async ({ window }) => { window.getByTestId('add-provider'); };`;
  const errors = run({ walk, claims: ['providers'], baseline: ['step-claim'] });
  assert.match(errors, /probe\.mjs performs no UI action/);
  assert.match(errors, /probe\.mjs asserts nothing/);
});

test('walking the built app after the live smoke launched it is red', () => {
  const built = `${RUNNER} release/mac-arm64/Cairn.app`;
  const baseline = ['providers', 'step-claim'];
  assert.match(
    run({ baseline, ci: `run: pnpm smoke\n${built}` }),
    /ci\.yml walks the built app after pnpm smoke/,
  );
  assert.equal(run({ baseline, ci: `${built}\nrun: pnpm smoke` }), '');
});

test('a walk that takes a step in one mode only is refused, because ci walks browser mode', () => {
  const walk = (extra) => `${REAL_WALK}export async function extra(window, mode, evidenceDir) {
  ${extra}
}
`;
  const errors = (extra) =>
    run({ walk: walk(extra), claims: ['providers'], baseline: ['step-claim'] });
  for (const branch of [
    "if (mode === 'local-server') await assertFailureCard(window, provider);",
    "if (mode !== 'browser') await window.reload();",
    "if ('browser' == mode) return;",
    "if (['local-server'].includes(mode)) await window.reload();",
    "if (mode.startsWith('local')) await window.reload();",
    'if (/server$/.test(mode)) await window.reload();',
    'await { browser: skip }[mode]?.(window);',
    "switch (mode) { case 'browser': break; default: await window.reload(); }",
    'if (mode) await window.reload();',
    'mode && (await window.reload());',
    'const go = mode ? window.reload() : null;',
    'if (mode in skips) return;',
  ]) {
    assert.match(
      errors(branch),
      /probe\.mjs branches on mode, so a step runs in some modes only/,
      branch,
    );
  }
  for (const naming of [
    '// the same steps in local-server mode. And in remote-server mode',
    `await window.screenshot({ path: join(evidenceDir, \`\${mode}-probe.png\`) });`,
    'await openRunTrace(window, mode, evidenceDir);',
    "await window.getByTestId('thinking-mode').click(); if (row.mode === 'fast') return;",
  ]) {
    assert.equal(errors(naming), '', naming);
  }
});

test('a journey that leaves browser mode out is refused, because ci would never walk it', () => {
  assert.match(
    run({
      walk: REAL_WALK,
      claims: ['providers'],
      baseline: ['step-claim'],
      modes: ['local-server', 'remote-server'],
    }),
    /probe does not list browser mode, so ci cannot walk it before a change lands/,
  );
});

test('a walk file the registry does not name is refused, because the runner never starts it', () => {
  assert.match(
    run({ baseline: ['providers', 'step-claim'], strayWalks: ['coordinator-chat.mjs'] }),
    /journeys\/coordinator-chat\.mjs is not registered .* never runs/,
  );
});

test('without feature-map.json, evaluate validates journeys, selectors, modes, and baseline ratchet', () => {
  const runWithoutMap = ({
    walk = REAL_WALK,
    claims = ['providers'],
    baseline = ['step-claim'],
  } = {}) => {
    const files = {
      [REGISTRY]: JSON.stringify({
        journeys: {
          probe: {
            features: claims,
            modes: ['local-server', 'remote-server', 'browser'],
          },
        },
      }),
      [BASELINE]: JSON.stringify({ features: baseline }),
      [WALK]: walk,
      '.github/workflows/ci.yml': RUNNER,
    };
    return evaluate({
      read: (path) => files[path] ?? null,
      walkFiles: ['probe.mjs'],
    });
  };

  const ok = runWithoutMap();
  assert.deepEqual(ok.errors, []);
  assert.deepEqual(ok.covered, ['providers']);

  const badWalk = runWithoutMap({ walk: 'await window.reload();\nassert.equal(1, 1);\n' });
  assert.ok(badWalk.errors.some((err) => err.includes('drives no UI selector or /app route')));

  const stale = runWithoutMap({ baseline: ['step-claim', 'providers'] });
  assert.ok(stale.errors.some((err) => err.includes('remove providers; it now has a journey')));
});

test('the packaged-journey-gate CLI exits 0 on the checked-in repository', () => {
  const result = spawnSync(
    process.execPath,
    [resolve(import.meta.dirname, 'packaged-journey-gate.mjs'), '--base', 'HEAD'],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(
    result.stdout,
    /packaged-journey-gate: ok \(\d+ feature\(s\) walked, \d+ on the baseline\)/,
  );
});
