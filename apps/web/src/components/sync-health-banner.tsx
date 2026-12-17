import type { MachineSyncHealth } from '@cairn/shared';
import { AlertTriangle } from 'lucide-react';
import { Link } from 'react-router';
import { useI18n } from '../i18n/provider.js';
import { settingsHref } from '../settings/settings-href.js';
import { NoticeBanner } from './notice-banner.js';
import { Button } from './ui/button.js';

export interface MachineWithSyncHealth {
  syncHealth?: MachineSyncHealth | null;
}

export function SyncHealthBanner({
  machines,
  className,
}: {
  machines: readonly MachineWithSyncHealth[];
  className?: string;
}) {
  const { t } = useI18n();

  let affectedMachines = 0;
  let conflicts = 0;
  let broken = 0;
  let warnings = 0;

  for (const m of machines) {
    const sh = m.syncHealth;
    if (!sh) continue;
    const isConflict = sh.globalInstructionsStatus === 'conflict';
    const mBroken = sh.brokenSymlinks.length;
    const mWarnings = sh.warnings.length;
    if (isConflict || mBroken > 0 || mWarnings > 0) {
      affectedMachines += 1;
      if (isConflict) conflicts += 1;
      broken += mBroken;
      warnings += mWarnings;
    }
  }

  if (affectedMachines === 0) return null;

  return (
    <div className={className} data-testid="sync-health-banner">
      <NoticeBanner
        tone="warning"
        icon={AlertTriangle}
        title={t('{count} 台设备存在同步告警或失效软链', { count: affectedMachines })}
        body={t(
          '含全局指令冲突 {conflicts} 台、失效软链 {broken} 条、告警 {warnings} 条，可前往设备页排查。',
          { conflicts, broken, warnings },
        )}
        actions={
          <Button
            variant="secondary"
            size="sm"
            data-testid="sync-health-banner-link"
            render={<Link to={settingsHref('machines')} />}
          >
            {t('在设备中查看')}
          </Button>
        }
      />
    </div>
  );
}
