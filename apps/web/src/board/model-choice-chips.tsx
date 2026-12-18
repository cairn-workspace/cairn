import type { PickModelBody, UsableFavorite } from '@cairn/shared';
import type { ReactNode } from 'react';
import { type ModelChoiceScope, useModelChoices, usePickModel } from '../api/model-choices.js';
import { ModelIdentity } from '../components/model-identity.js';
import { Button } from '../components/ui/button.js';
import { RingSpinner } from '../components/ui/ring-spinner.js';
import { toastError } from '../components/ui/toaster.js';
import { useI18n } from '../i18n/provider.js';

function chipKey(model: PickModelBody): string {
  return `${model.provider}/${model.modelId}/${model.thinkingLevel ?? ''}`;
}

function ModelChoiceChips({
  scope,
  models,
  className,
  variant,
}: {
  scope: ModelChoiceScope;
  models: readonly UsableFavorite[];
  className: string;
  variant: 'ghost' | 'secondary';
}) {
  const { t } = useI18n();
  const pick = usePickModel(scope);
  const pressed = pick.isPending ? pick.variables : null;
  return models.map((model) => {
    const key = chipKey(model);
    const busy = pressed != null && chipKey(pressed) === key;
    return (
      <Button
        key={key}
        variant={variant}
        size={variant === 'secondary' ? 'sm' : 'default'}
        data-testid="model-choice"
        data-model={`${model.provider}/${model.modelId}`}
        disabled={pick.isPending}
        aria-busy={busy || undefined}
        className={className}
        onClick={() =>
          pick.mutate(
            {
              provider: model.provider,
              modelId: model.modelId,
              thinkingLevel: model.thinkingLevel,
            },
            { onError: (error) => toastError(t('换模型失败，请重试。'), error) },
          )
        }
      >
        {busy ? (
          <RingSpinner data-icon="inline-start" />
        ) : (
          <ModelIdentity mark model={model} markClassName="size-3.5" />
        )}
        {t('改用 {model}', { model: model.name })}
      </Button>
    );
  });
}

export function ModelChoices({
  scope,
  stopKey,
  className,
  variant = 'ghost',
  fallback = null,
}: {
  scope: ModelChoiceScope;
  stopKey: string;
  className: string;
  variant?: 'ghost' | 'secondary';
  fallback?: ReactNode;
}) {
  const models = useModelChoices(scope, stopKey);
  return models.length > 0 ? (
    <ModelChoiceChips scope={scope} models={models} className={className} variant={variant} />
  ) : (
    fallback
  );
}
