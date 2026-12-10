import { attachmentExtOf } from '@cairn/shared';
import { cn } from 'cn';
import { Check, ChevronDown, X } from 'lucide-react';
import { createContext, type ReactNode, useContext, useLayoutEffect } from 'react';
import { createPortal } from 'react-dom';
import { FileGlyph } from '../components/file-glyph.js';
import { KeyedMenuContent, KeyedMenuItem } from '../components/menu-keys.js';
import { Button } from '../components/ui/button.js';
import {
  DropdownMenu,
  DropdownMenuGroup,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '../components/ui/dropdown-menu.js';
import { Separator } from '../components/ui/separator.js';
import { useI18n } from '../i18n/provider.js';
import type { FileTarget } from './file-pane.js';

export interface SidePanelHead {
  slot: HTMLElement | null;
  files: readonly FileTarget[];
  activeFileKey: string | null;
  onSelectFile: (target: FileTarget) => void;
  onCloseFile: (key: string) => void;
  onCloseOtherFiles: (key: string) => void;
  stacked: boolean;
  claim: (claimed: boolean) => void;
}

export const SidePanelHeadContext = createContext<SidePanelHead | null>(null);

function baseName(name: string): string {
  const ext = attachmentExtOf(name);
  return ext === '' ? name : name.slice(0, -(ext.length + 1));
}

export const LABEL_BELOW_FULL = '@max-[800px]:sr-only';

export const HEAD_TITLE =
  'h-7 min-w-7 shrink gap-1.5 overflow-hidden px-1.5 font-medium text-foreground aria-expanded:bg-(--hover-1)';

export function HeadRule({ className }: { className?: string }) {
  return (
    <Separator
      orientation="vertical"
      className={cn('mx-1 h-4 data-vertical:self-center', className)}
    />
  );
}

export function FileSwitcher({ name, menu }: { name: string; menu?: ReactNode }) {
  const { t } = useI18n();
  const head = useContext(SidePanelHeadContext);
  const files = head?.files ?? [];
  const activeKey = head?.activeFileKey ?? null;
  const active = files.find((file) => file.key === activeKey);
  const ext = attachmentExtOf(name).toUpperCase();
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            variant="ghost"
            size="sm"
            data-testid="artifact-name"
            data-name={active?.name ?? name}
            className={HEAD_TITLE}
          />
        }
      >
        <FileGlyph name={activeKey ?? name} />
        <span className="truncate">{baseName(name)}</span>
        {ext !== '' && (
          <span className={`flex-none font-normal text-content-secondary ${LABEL_BELOW_FULL}`}>
            {`· ${ext}`}
          </span>
        )}
        <ChevronDown aria-hidden className="size-4 flex-none text-content-secondary" />
      </DropdownMenuTrigger>
      <KeyedMenuContent align="start" className="w-64">
        {files.length > 1 && (
          <>
            <DropdownMenuGroup>
              <DropdownMenuLabel>{t('打开的文件')}</DropdownMenuLabel>
              {files.map((file) => {
                const current = file.key === activeKey;
                return (
                  <div key={file.key} className="flex items-center gap-0.5">
                    <KeyedMenuItem
                      data-testid="artifact-switch-file"
                      aria-current={current ? 'true' : undefined}
                      onClick={() => head?.onSelectFile(file)}
                      className="min-w-0 flex-1"
                    >
                      <FileGlyph name={file.key} />
                      <span className="min-w-0 flex-1 truncate">{file.name}</span>
                      {current && <Check aria-hidden className="size-4 flex-none" />}
                    </KeyedMenuItem>
                    {!current && (
                      <KeyedMenuItem
                        data-testid="artifact-switch-close"
                        aria-label={t('关闭 {name}', { name: file.name })}
                        title={t('关闭 {name}', { name: file.name })}
                        onClick={() => head?.onCloseFile(file.key)}
                        className="w-8 flex-none justify-center px-0 pointer-coarse:w-11"
                      >
                        <X aria-hidden className="size-4 text-content-secondary" />
                      </KeyedMenuItem>
                    )}
                  </div>
                );
              })}
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
          </>
        )}
        {menu}
        {head !== null && activeKey !== null && (
          <>
            {menu !== undefined && <DropdownMenuSeparator />}
            <KeyedMenuItem
              shortcut="C"
              data-testid="artifact-close-file"
              onClick={() => head.onCloseFile(activeKey)}
            >
              <X aria-hidden />
              {t('关闭这个文件')}
            </KeyedMenuItem>
            {files.length > 1 && (
              <KeyedMenuItem
                inset
                shortcut="O"
                data-testid="artifact-close-other-files"
                onClick={() => head.onCloseOtherFiles(activeKey)}
              >
                {t('关闭其他文件')}
              </KeyedMenuItem>
            )}
          </>
        )}
      </KeyedMenuContent>
    </DropdownMenu>
  );
}

export function HeadSlot({ children }: { children: ReactNode }) {
  const head = useContext(SidePanelHeadContext);
  const claim = head?.claim;
  useLayoutEffect(() => {
    if (claim === undefined) return;
    claim(true);
    return () => claim(false);
  }, [claim]);
  if (head === null || head.stacked) {
    return (
      <div
        data-testid="artifact-toolbar"
        className="@container flex h-11 min-w-0 flex-none items-center gap-1 overflow-hidden border-b border-border pr-3 pl-4"
      >
        {children}
      </div>
    );
  }
  if (head.slot === null) return null;
  return createPortal(
    <div
      data-testid="artifact-toolbar"
      className="@container flex min-w-0 flex-1 items-center gap-1"
    >
      {children}
    </div>,
    head.slot,
  );
}
