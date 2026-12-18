import type { RouteUse, RuleFix } from '@cairn/shared';
import { cn } from 'cn';
import { Link, type Location, type To, useLocation } from 'react-router';
import { ApiError } from '../api/client.js';
import type { RuleRepair } from '../api/model-routing.js';
import { useLiveData } from '../api/provider.js';
import { useRoutingSettingsMutations } from '../api/routing-settings.js';
import { Button } from '../components/ui/button.js';
import { toastError } from '../components/ui/toaster.js';
import { blockDemoWrite } from '../demo/demo-gate.js';
import { useI18n } from '../i18n/provider.js';
import { inAppTo, sameSurfaceTo } from '../nav/app-nav.js';
import { settingsHref } from '../settings/settings-href.js';

export function useRuleFix() {
  const { t } = useI18n();
  const { live, teamId } = useLiveData();
  const mutations = useRoutingSettingsMutations(teamId);
  const pendingUse = mutations.fixRule.isPending
    ? (mutations.fixRule.variables?.use ?? null)
    : null;
  const apply = (use: RouteUse, fix: RuleFix) => {
    if (!live) {
      blockDemoWrite();
      return;
    }
    mutations.fixRule.mutate(
      { use, fix },
      {
        onError: (error) =>
          toastError(
            error instanceof ApiError && error.status === 409
              ? t('这条规则刚被修改，已重新读取，请再次确认。')
              : t('修复失败，请重试。'),
            error,
          ),
      },
    );
  };
  return { pendingUse, apply };
}

function repairHref(repair: Exclude<RuleRepair, { kind: 'apply' }>, place: Location): To {
  if (repair.kind === 'project')
    return inAppTo(`/app/project/${repair.projectId}/settings`, place.search);
  if (repair.kind === 'machines') return inAppTo(settingsHref('machines'), place.search);
  return sameSurfaceTo(place, (params) => {
    params.delete('tab');
    params.delete('item');
    if (repair.item !== undefined) params.set('item', repair.item);
    return params;
  });
}

/** The one 修复 control: the rule-issue list and the routing graph render the same action for a rule. */
export function RuleRepairButton({
  repair,
  label,
  size,
  testId,
  className,
  fixer,
}: {
  repair: RuleRepair;
  label: string;
  size: 'sm' | 'xs';
  testId: string;
  className?: string;
  fixer: ReturnType<typeof useRuleFix>;
}) {
  const { t } = useI18n();
  const location = useLocation();
  const common = {
    variant: 'secondary' as const,
    size,
    'data-testid': testId,
    'data-repair': repair.kind,
    'aria-label': t('修复 {use}', { use: label }),
    className: cn('max-sm:h-11 pointer-coarse:h-11', className),
  };
  if (repair.kind === 'apply') {
    return (
      <Button
        {...common}
        disabled={fixer.pendingUse !== null}
        onClick={() => fixer.apply(repair.use, repair.fix)}
      >
        {t('修复')}
      </Button>
    );
  }
  return (
    <Button {...common} render={<Link to={repairHref(repair, location)} />}>
      {t('修复')}
    </Button>
  );
}
