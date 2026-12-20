import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, test } from 'vitest';
import { turnErrorCopy } from '../src/api/mappers.js';
import { QueueWaitCard, TurnFailureCard } from '../src/coordinator/turn-failure.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { EN } from '../src/i18n/en.js';
import { type TFunc, translate } from '../src/i18n/translate.js';

const translateFor =
  (locale: 'zh' | 'en'): TFunc =>
  (source, vars) =>
    translate(locale, EN, source, vars);

describe('Worker conversation turn failure & queue wait copy (#5709)', () => {
  test('turnErrorCopy does not blame Coordinator when role is worker', () => {
    const tZh = translateFor('zh');
    const tEn = translateFor('en');
    const workerErrors = [
      { message: 'Request timed out after 120 seconds while waiting for model response' },
      { message: 'You exceeded your current quota', provider: 'OpenAI' },
      { message: '503 service overloaded', provider: 'OpenAI' },
      { message: 'model_not_found', model: 'gpt-x' },
      { message: '500 internal server error', provider: 'OpenAI' },
      { message: 'No model configured for this turn' },
      { message: 'no available model in runtime', failureCode: 'runtime_no_model' },
      { message: 'max turns reached', failureCode: 'turn_limit' },
    ];
    for (const error of workerErrors) {
      const copy = turnErrorCopy(error, false, 'worker');
      expect(tZh(copy.title, copy.vars)).not.toContain('Coordinator');
      expect(tZh(copy.why, copy.vars)).not.toContain('Coordinator');
      expect(tEn(copy.title, copy.vars)).not.toContain('Coordinator');
      expect(tEn(copy.why, copy.vars)).not.toContain('Coordinator');
    }
  });

  test('TurnFailureCard with turnRole="worker" uses task model label and does not link to #route-coordinator', () => {
    const html = renderToStaticMarkup(
      h(
        MemoryRouter,
        null,
        h(
          I18nProvider,
          {
            initialLocale: 'zh',
            children: h(TurnFailureCard, {
              turnRole: 'worker',
              error: {
                message: 'Request timed out after 120 seconds while waiting for model response',
              },
              onRetry: () => {},
              onDismiss: () => {},
            }),
          },
        ),
      ),
    );
    expect(html).not.toContain('Coordinator');
    expect(html).not.toContain('#route-coordinator');
    expect(html).toContain('换任务模型');
    expect(html).toContain('/app/settings/routing');
  });

  test('QueueWaitCard with turnRole="worker" does not blame Coordinator computer', () => {
    const html = renderToStaticMarkup(
      h(
        MemoryRouter,
        null,
        h(
          I18nProvider,
          {
            initialLocale: 'zh',
            children: h(QueueWaitCard, {
              turnRole: 'worker',
              wait: { kind: 'no-computer' },
              onDismiss: () => {},
            }),
          },
        ),
      ),
    );
    expect(html).not.toContain('Coordinator');
    expect(html).toContain('任务的电脑尚未就绪');
  });
});
