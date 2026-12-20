import { SegmentedTabs } from '../../../components/segmented.js';
import { useI18n } from '../../../i18n/provider.js';

export type ViewMode = 'preview' | 'source';

// A file with a rendered form opens rendered wherever it opens, 源码 one click away (owner decision 2026-12-12).
export const OPEN_VIEW_MODE: ViewMode = 'preview';

export function ViewModeSwitch({
  value,
  onChange,
  disabled = false,
}: {
  value: ViewMode;
  onChange: (next: ViewMode) => void;
  disabled?: boolean;
}) {
  const { t } = useI18n();
  return (
    <SegmentedTabs
      value={value}
      label={t('显示方式')}
      onChange={onChange}
      options={[
        { value: 'preview', label: t('预览'), testId: 'artifact-mode-preview', disabled },
        { value: 'source', label: t('源码'), testId: 'artifact-mode-source', disabled },
      ]}
    />
  );
}
