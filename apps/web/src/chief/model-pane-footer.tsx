import { ChevronRight } from 'lucide-react';
import { Link } from 'react-router';
import { useI18n } from '../i18n/provider.js';
import { FREQUENT_MODELS_HREF } from '../resources/hrefs.js';

const LINK_CLS =
  'flex flex-none items-center text-(--text-secondary) hover:text-foreground focus-visible:rounded-(--radius-tile) outline-none';

export function PaneFooter({ onLeave }: { onLeave: () => void }) {
  const { t } = useI18n();
  return (
    <div className="flex flex-none items-center justify-between gap-2 border-t border-border px-3 py-2 text-caption text-content-secondary">
      <span data-testid="composer-model-footnote">{t('只改这个对话，下一轮起生效')}</span>
      <Link
        to={FREQUENT_MODELS_HREF}
        data-testid="composer-model-edit-favorites"
        className={LINK_CLS}
        onClick={onLeave}
      >
        {t('编辑常用模型')}
        <ChevronRight aria-hidden className="size-4" />
      </Link>
    </div>
  );
}
