import { X } from 'lucide-react';
import { type KeyboardEvent, useEffect, useRef } from 'react';
import { Button } from '../components/ui/button.js';
import { SearchField, SearchInput } from '../components/ui/search-field.js';
import { useI18n } from '../i18n/provider.js';
import { isImeComposing } from '../lib/ime.js';

export function MadeSearch({
  value,
  onChange,
  onClose,
}: {
  value: string;
  onChange: (next: string) => void;
  onClose: () => void;
}) {
  const { t } = useI18n();
  const ref = useRef<HTMLInputElement | null>(null);
  useEffect(() => {
    ref.current?.focus();
  }, []);
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (isImeComposing(event) || event.key !== 'Escape') return;
    event.preventDefault();
    event.stopPropagation();
    onClose();
  };
  return (
    <div className="flex flex-none px-4 pb-3">
      <SearchField
        className="flex-1"
        trailing={
          value !== '' ? (
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              data-testid="made-search-clear"
              aria-label={t('清空搜索')}
              onClick={() => {
                onChange('');
                ref.current?.focus();
              }}
              className="-mr-1.5 size-6 rounded-full text-content-secondary hover:text-foreground pointer-coarse:size-9"
            >
              <X aria-hidden="true" className="size-3.5" strokeWidth={1.75} />
            </Button>
          ) : null
        }
      >
        <SearchInput
          ref={ref}
          data-testid="made-search"
          aria-label={t('搜索成果')}
          placeholder={t('搜索成果…')}
          value={value}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={onKeyDown}
        />
      </SearchField>
    </div>
  );
}
