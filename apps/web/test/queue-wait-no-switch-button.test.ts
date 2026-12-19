import { runnerOfflineContentSchema } from '@cairn/shared';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, test } from 'vitest';
import { QueueWaitCard } from '../src/coordinator/turn-failure.js';
import { TooltipProvider } from '../src/components/ui/tooltip.js';
import { I18nProvider } from '../src/i18n/provider.js';

const TURN_FAILURE = resolve(import.meta.dirname, '../src/coordinator/turn-failure.tsx');
const MESSAGE_ROWS = resolve(import.meta.dirname, '../src/coordinator/chief-message-rows.tsx');
const ROUTES_CHIEF = resolve(
  import.meta.dirname,
  '../../../apps/server/src/routes/coordinator.ts',
);
const STEP_RECORD = resolve(
  import.meta.dirname,
  '../../../packages/shared/src/records/step.ts',
);
const CHIEF_RECORD = resolve(
  import.meta.dirname,
  '../../../packages/shared/src/records/chief.ts',
);
const MESSAGE_RECORD = resolve(
  import.meta.dirname,
  '../../../packages/shared/src/records/message.ts',
);

describe('R4 seamless runner retires manual switch-machine buttons, route, and legacy protocol fields', () => {
  test('QueueWaitCard renders offline status without any manual switch button', () => {
    const html = renderToStaticMarkup(
      createElement(
        MemoryRouter,
        null,
        createElement(I18nProvider, {
          initialLocale: 'zh',
          children: createElement(
            TooltipProvider,
            null,
            createElement(QueueWaitCard, {
              wait: {
                kind: 'machine-offline',
                machine: "ian's Mac mini",
                stepId: 'chief-step-1',
              },
              onDismiss: () => {},
            }),
          ),
        }),
      ),
    );
    expect(html).toContain('chief-queue-wait-card');
    expect(html).not.toContain('chief-queue-switch-machine');
    expect(html).not.toContain('改在');

    const turnFailureSrc = readFileSync(TURN_FAILURE, 'utf8');
    const messageRowsSrc = readFileSync(MESSAGE_ROWS, 'utf8');
    const routesChiefSrc = readFileSync(ROUTES_CHIEF, 'utf8');
    expect(turnFailureSrc).not.toContain('chief-queue-switch-machine');
    expect(messageRowsSrc).not.toContain('本次改在 {name} 上运行');
    expect(routesChiefSrc).not.toContain('/api/chief/steps/:stepId/switch-machine');
  });

  test('shared step, chief, and runner-offline records retain no legacy alternateMachines, manual-switch, or alternative fields', () => {
    const stepSrc = readFileSync(STEP_RECORD, 'utf8');
    const chiefSrc = readFileSync(CHIEF_RECORD, 'utf8');
    const messageSrc = readFileSync(MESSAGE_RECORD, 'utf8');

    expect(stepSrc).not.toContain('alternateMachines');
    expect(stepSrc).not.toContain('manual-switch');
    expect(chiefSrc).not.toContain('alternateMachines');
    const runnerOfflineBlock =
      /export const runnerOfflineContentSchema = z\.object\(\{[\s\S]*?\}\);/.exec(messageSrc)?.[0] ??
      '';
    expect(runnerOfflineBlock.length).toBeGreaterThan(0);
    expect(runnerOfflineBlock).not.toContain('alternative:');
    expect('alternative' in runnerOfflineContentSchema.shape).toBe(false);
  });
});
