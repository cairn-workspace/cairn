import { expect, type Locator, type Page, test } from '@playwright/test';
import { AGENT, mockLive, teamProvider, THREAD } from './chief-home-mock';

const modelPill = (page: Page) => page.getByTestId('composer-model-pill');
const providerRow = (picker: Locator, key: string) =>
  picker.locator(`[data-testid="model-provider"][data-provider-key="${key}"]`);

const SETTINGS_ORDER = [
  'account:claude',
  'account:codex',
  'account:devin',
  'account:opencode',
  'account:antigravity',
  'account:codebuddy',
  'provider:prov-copilot',
  'provider:prov-anthropic',
  'provider:prov-relay',
];

test('the composer pill opens on the provider holding the model; each provider lists its favourite models first', async ({
  page,
}) => {
  await page.goto('/app?scenario=home-c-models');
  const pill = modelPill(page);
  await expect(pill).toContainText('Claude Sonnet 5（R3 网关）');
  await pill.click();
  const picker = page.getByTestId('composer-model-picker');
  await expect(picker).toBeVisible();
  await expect(picker.getByTestId('model-follow')).toContainText('跟随项目默认');
  const providers = picker.getByTestId('model-provider');
  await expect
    .poll(() => providers.evaluateAll((rows) => rows.map((row) => row.getAttribute('data-provider-key'))))
    .toEqual(SETTINGS_ORDER);
  const relay = providerRow(picker, 'provider:prov-relay');
  await expect(relay).toContainText('R3 网关');
  await expect(relay).toHaveAttribute('aria-selected', 'true');
  await expect(relay.getByTestId('model-current-dot')).toHaveCount(0);
  const models = picker.getByTestId('model-option');
  await expect(models).toHaveCount(2);
  await expect(models.nth(0)).toContainText('Claude Sonnet 5（R3 网关）');
  await expect(models.nth(1)).toContainText('GPT-5.2（R3 网关）');
  await expect(picker).not.toContainText('Claude Opus 4.5');
  await expect(picker).toContainText('只改这个对话，下一轮起生效');
  await expect(picker.getByRole('link', { name: '编辑常用模型' })).toBeVisible();
  const claude = providerRow(picker, 'account:claude');
  await expect(claude).toHaveText(/^Claude\s*\d/);
  await claude.click();
  await expect(models).toHaveCount(2);
  await expect(models.nth(0)).toContainText('claude-opus-4-5');
  await models.nth(0).click();
  await expect(picker).toHaveCount(0);
  await expect(pill).toContainText('claude-opus-4-5');
  await pill.click();
  await expect(providerRow(page.getByTestId('composer-model-picker'), 'account:claude').getByTestId('model-current-dot')).toHaveCount(1);
  await page.getByTestId('model-follow').click();
  await expect(pill).toContainText('Claude Sonnet 5（R3 网关）');
});

test('a provider Settings lists with no model stays in its place, quiet, and says it has none', async ({ page }) => {
  await page.goto('/app?scenario=home-c-models');
  await modelPill(page).click();
  const picker = page.getByTestId('composer-model-picker');
  const codex = providerRow(picker, 'account:codex');
  await expect(codex).toHaveText('Codex');
  await codex.click();
  await expect(picker.getByTestId('model-option')).toHaveCount(0);
  await expect(picker.getByTestId('model-provider-empty')).toBeVisible();
});

test('the keyboard moves down a column, into the models, back, and Escape steps back before it closes', async ({
  page,
}) => {
  await page.goto('/app?scenario=home-c-models');
  const pill = modelPill(page);
  await pill.click();
  const picker = page.getByTestId('composer-model-picker');
  const claude = providerRow(picker, 'account:claude');
  await expect(picker.getByTestId('model-follow')).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(claude).toBeFocused();
  await page.keyboard.press('ArrowDown');
  await expect(providerRow(picker, 'account:codex')).toBeFocused();
  await page.keyboard.press('ArrowUp');
  await expect(claude).toBeFocused();
  await page.keyboard.press('ArrowRight');
  await expect(picker.getByTestId('model-option').first()).toBeFocused();
  await expect(picker.getByTestId('model-option').first()).toContainText('claude-opus-4-5');
  await page.keyboard.press('ArrowLeft');
  await expect(claude).toBeFocused();
  await page.keyboard.press('Enter');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Escape');
  await expect(picker).toBeVisible();
  await expect(claude).toBeFocused();
  await page.keyboard.press('Enter');
  await page.keyboard.press('ArrowDown');
  await page.keyboard.press('Enter');
  await expect(picker).toHaveCount(0);
  await expect(pill).toContainText('claude-sonnet-5');
  await pill.click();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('composer-model-picker')).toHaveCount(0);
});

test('a provider out of quota stays in place, opens to its models and cannot be picked', async ({
  page,
}) => {
  await page.goto('/app?scenario=home-c-models-out');
  const pill = modelPill(page);
  await pill.click();
  const picker = page.getByTestId('composer-model-picker');
  const claude = providerRow(picker, 'account:claude');
  await expect(claude).toHaveAttribute('data-out', 'true');
  await claude.click();
  await expect(picker.getByTestId('model-out-note')).toContainText('额度用完');
  const models = picker.getByTestId('model-option');
  await expect(models).toHaveCount(2);
  await models.first().click({ force: true });
  await expect(picker).toBeVisible();
  await expect(pill).toContainText('Claude Sonnet 5（R3 网关）');
});

test('without favourites the picker lists every model under its provider, nothing folded', async ({
  page,
}) => {
  await page.goto('/app?scenario=home-c-models-none');
  await modelPill(page).click();
  const picker = page.getByTestId('composer-model-picker');
  await expect(picker.getByTestId('model-follow')).toContainText('跟随项目默认');
  await expect(picker.getByTestId('model-provider')).toHaveCount(SETTINGS_ORDER.length);
  await expect(picker.getByTestId('model-option')).toHaveCount(3);
  await expect(picker.getByTestId('model-fold')).toHaveCount(0);
});

test('a provider folds its other models behind one row that opens them in place', async ({
  page,
}) => {
  await page.goto('/app?scenario=home-c-models');
  await modelPill(page).click();
  const picker = page.getByTestId('composer-model-picker');
  const fold = picker.getByTestId('model-fold');
  await expect(fold).toHaveText('其他 1 个模型');
  await expect(fold).toHaveAttribute('aria-expanded', 'false');
  await fold.click();
  await expect(picker.getByTestId('model-option')).toHaveCount(3);
  await picker.getByTestId('model-option').filter({ hasText: 'Claude Opus 4.5' }).click();
  await expect(picker).toHaveCount(0);
  await expect(modelPill(page)).toContainText('Claude Opus 4.5（R3 网关）');
});

test('opened before the model list arrives, the picker shows it loading, then opens on the provider holding the pinned model', async ({
  page,
}) => {
  const pinned = { provider: 'dclaude', modelId: 'claude-opus-5' };
  let release: () => void = () => undefined;
  const sourcesArrive = new Promise<void>((resolve) => {
    release = resolve;
  });
  await mockLive(page, { threads: [THREAD], messages: [] }, (path, _route, json) => {
    if (path === '/api/teams/t1/providers')
      return json({
        presets: [],
        providers: [teamProvider('proxy', 'domestic-proxy'), teamProvider('dclaude', 'domestic-claude')],
      });
    if (path === '/api/teams/t1/model-sources')
      return sourcesArrive.then(() =>
        json({
          sources: [
            { runtime: 'pi', provider: 'proxy', providerLabel: 'domestic-proxy', installed: true, models: [{ id: 'glm-5.3', name: 'glm-5.3' }] },
            { runtime: 'pi', provider: 'dclaude', providerLabel: 'domestic-claude', installed: true, models: [{ id: 'claude-opus-5', name: 'claude-opus-5' }] },
          ],
        }),
      );
    if (path === '/api/teams/t1/top-models')
      return json({
        models: [
          { provider: 'proxy', modelId: 'glm-5.3', thinkingLevel: null },
          { ...pinned, thinkingLevel: null },
        ],
        updatedAt: 1,
      });
    if (path === '/api/teams/t1/chief')
      return json({
        chief: { id: 'chief-u1-t1', userId: 'u1', teamId: 't1', agent: { agentId: 'agent-1' }, lastTurnAt: null, createdAt: 0, tz: null },
        agentActor: AGENT,
        context: null,
        watches: [],
        wakes: [],
        conversationModel: {
          choice: { ...pinned, thinkingLevel: null },
          next: pinned,
          projectDefault: { provider: 'proxy', modelId: 'glm-5.3' },
          fromNextTurn: false,
          out: null,
        },
      });
    return undefined;
  });
  await page.goto('/app');
  await modelPill(page).click();
  const picker = page.getByTestId('composer-model-picker');
  await expect(picker.getByTestId('model-loading')).toBeVisible();

  release();
  await expect(providerRow(picker, 'provider:p-dclaude')).toHaveAttribute('aria-selected', 'true');
  await expect(providerRow(picker, 'provider:p-proxy')).toHaveAttribute('aria-selected', 'false');
  await expect(picker.getByTestId('model-option')).toHaveText(['claude-opus-5']);
});

test('the picker shows each model name and the project default in full beside its note', async ({
  page,
}) => {
  await page.goto('/app?scenario=home-c-models');
  await modelPill(page).click();
  const picker = page.getByTestId('composer-model-picker');
  await expect(picker).toBeVisible();
  const clipped = await picker.evaluate((root) =>
    [...root.querySelectorAll('[data-testid="model-option"] span, [data-testid="model-follow"] span')]
      .filter((node) => node.childElementCount === 0 && node.scrollWidth > node.clientWidth + 1)
      .map((node) => node.textContent),
  );
  expect(clipped).toEqual([]);
});

const doubaoSources = (provider: string, modelId: string) => ({
  sources: [
    {
      provider,
      providerLabel: '豆包',
      runtime: 'acp',
      installed: true,
      runnable: true,
      hostname: 'mac',
      models: [{ id: modelId, name: 'GLM 5.4', thinkingLevels: ['low', 'high', 'max'], thinkingDefault: 'high' }],
    },
  ],
});

const NO_MODEL_CHOICE = { choice: null, next: null, projectDefault: null, fromNextTurn: false, out: null };
const chiefWith = (conversationModel: unknown) => ({
  chief: { id: 'chief-u1-t1', userId: 'u1', teamId: 't1', agent: { agentId: 'agent-1' }, lastTurnAt: null, createdAt: 0, tz: null },
  agentActor: AGENT,
  context: null,
  watches: [],
  wakes: [],
  conversationModel,
});

const doubaoMachine = (accounts: unknown[]) => ({
  id: 'm-mac',
  name: 'mac',
  online: true,
  capabilities: {
    accounts: { doubao: { activeAccountId: accounts.length === 0 ? null : 'db-1', accounts } },
  },
});

test('Doubao models sit under the Doubao subscription like any vendor, with no row of their own', async ({ page }) => {
  const provider = 'acp:doubao';
  const modelId = 'person-glm-5-4';
  const model = NO_MODEL_CHOICE;
  await mockLive(
    page,
    {
      threads: [THREAD],
      messages: [],
      machines: [doubaoMachine([{ id: 'db-1', label: '豆包', state: 'signed-in', paused: false }])],
    },
    (path, route, json) => {
      if (path === '/api/teams/t1/model-sources') return json(doubaoSources(provider, modelId));
      if (path === '/api/teams/t1/chief') return json(chiefWith(model));
      if (path.endsWith('/model') && route.request().method() === 'PUT')
        return json({ ...model, choice: route.request().postDataJSON().model });
      return undefined;
    },
  );
  await page.goto('/app');
  await modelPill(page).click();
  const picker = page.getByTestId('composer-model-picker');
  await expect(picker.locator(`[data-provider-key="${provider}"]`)).toHaveCount(0);
  const doubao = providerRow(picker, 'account:doubao');
  await expect(doubao).toHaveText(/^豆包/);
  await expect(doubao.locator('image[href="/doubao.png"]')).toBeVisible();
  await doubao.click();
  await expect(picker.getByTestId('model-option')).toHaveText(['GLM 5.4']);
  await expect(picker.getByLabel('GLM 5.4 的思考强度')).toHaveCount(0);
  const saved = page.waitForRequest((req) => req.method() === 'PUT' && req.url().endsWith('/model'));
  await picker.getByTestId('model-option').click();
  expect((await saved).postDataJSON().model).toEqual({ provider, modelId, thinkingLevel: null });
});

test('the picker leaves Doubao out until an account is signed in on some runner', async ({ page }) => {
  await mockLive(page, { threads: [THREAD], messages: [], machines: [doubaoMachine([])] }, (path, _route, json) => {
    if (path === '/api/teams/t1/model-sources') return json(doubaoSources('acp:doubao', 'person-glm-5-4'));
    if (path === '/api/teams/t1/chief') return json(chiefWith(NO_MODEL_CHOICE));
    return undefined;
  });
  await page.goto('/app');
  await modelPill(page).click();
  const picker = page.getByTestId('composer-model-picker');
  await expect(picker.getByTestId('model-follow')).toBeVisible();
  await expect(providerRow(picker, 'account:doubao')).toHaveCount(0);
  await expect(picker.locator('[data-provider-key="acp:doubao"]')).toHaveCount(0);
});
