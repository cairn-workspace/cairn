import { artifactScopeOf } from '@cairn/shared';
import { useArtifactOf } from '../../api/hooks.js';
import { useLiveData } from '../../api/provider.js';
import { DelayedArtifactFrame } from '../../components/loading-frames.js';
import { SegmentedTabs } from '../../components/segmented.js';
import { attachmentIdFromKey } from '../../detail/attachment-chip.js';
import { useI18n } from '../../i18n/provider.js';
import { useKeyCommand } from '../../keymap/keymap.js';
import { type FileTarget, isStoredAttachmentKey } from '../file-pane.js';
import { ArtifactPanelControlContext } from './artifact-panel-control.js';
import { useArtifactPanel } from './artifact-route.js';
import { FileArtifact } from './file-artifact.js';
import { PageArtifact } from './page-artifact.js';

// Escape on a toast's own controls belongs to the toast.
const fromToast = (event: KeyboardEvent | null): boolean =>
  event?.target instanceof HTMLElement &&
  event.target.closest('[role="status"][data-kind]') !== null;

/** Escape closes a sub-view of the open file (its history) before the panel. */
export function useArtifactEscape(enabled: boolean, onEscape: () => void): void {
  useKeyCommand(
    'artifact.closeHistory',
    (event) => {
      if (fromToast(event)) return false;
      onEscape();
      return undefined;
    },
    enabled,
  );
}

type Focus = 'chat' | 'artifact';

const CHAT_BESIDE_ARTIFACT = 'flex-none w-[clamp(440px,46%,760px)]';

function besideClass(wide: boolean, full: boolean): string {
  return wide ? (full ? 'hidden' : CHAT_BESIDE_ARTIFACT) : '';
}

export function artifactColumns(input: {
  wide: boolean;
  full: boolean;
  focus: Focus;
  threadBeside: boolean;
}): { chat: string; thread: string | null } {
  const thread = input.threadBeside && input.wide;
  if (thread) return { chat: 'hidden', thread: input.full ? 'hidden' : '' };
  if (input.wide) return { chat: besideClass(true, input.full), thread: null };
  return { chat: input.focus === 'artifact' ? 'hidden' : '', thread: null };
}
export interface ArtifactRef {
  todoId: string;
  fileName: string;
}

export function useActiveArtifact(): ArtifactRef | null {
  const { live } = useLiveData();
  const { target } = useArtifactPanel();
  const artifactQ = useArtifactOf(
    attachmentIdFromKey(target?.key ?? ''),
    live && target !== null && isStoredAttachmentKey(target.key),
  );
  const artifact = target === null ? null : (artifactQ.data ?? null);
  return artifact === null ? null : { todoId: artifact.todoId, fileName: artifact.fileName };
}

function FocusSwitch({ value, onChange }: { value: Focus; onChange: (next: Focus) => void }) {
  const { t } = useI18n();
  return (
    <SegmentedTabs
      value={value}
      label={t('对话或文件')}
      onChange={onChange}
      options={[
        { value: 'chat', label: t('对话'), testId: 'artifact-focus-chat' },
        { value: 'artifact', label: t('文件'), testId: 'artifact-focus-artifact' },
      ]}
    />
  );
}

export function ArtifactBody({
  target,
  keptTargets = [],
  active,
  closePanel,
}: {
  target: FileTarget | null;
  keptTargets?: readonly FileTarget[];
  active: boolean;
  closePanel: () => void;
}) {
  useKeyCommand(
    'artifact.close',
    (event) => {
      if (fromToast(event)) return false;
      closePanel();
      return undefined;
    },
    active,
  );

  const entries =
    target !== null && !keptTargets.some((item) => item.key === target.key)
      ? [...keptTargets, target]
      : keptTargets;

  return (
    <div className="artifact-panel-enter flex min-h-0 flex-1 flex-col">
      {entries.map((entry) => {
        const isCurrent = active && target !== null && entry.key === target.key;
        return (
          <ArtifactPanelControlContext.Provider key={entry.key} value={{ active: isCurrent }}>
            <div
              hidden={!isCurrent}
              aria-hidden={!isCurrent || undefined}
              data-artifact-keepalive-key={entry.key}
              data-artifact-active={isCurrent ? 'true' : 'false'}
              className={isCurrent ? 'pane-stage-enter flex min-h-0 flex-1 flex-col' : 'hidden'}
            >
              <ArtifactTab target={entry} />
            </div>
          </ArtifactPanelControlContext.Provider>
        );
      })}
    </div>
  );
}

export function ArtifactFocusSwitch({
  value,
  onChange,
}: {
  value: Focus;
  onChange: (next: Focus) => void;
}) {
  return <FocusSwitch value={value} onChange={onChange} />;
}

function ArtifactTab({ target }: { target: FileTarget }) {
  const { live } = useLiveData();
  const stored = isStoredAttachmentKey(target.key);
  const artifactQ = useArtifactOf(attachmentIdFromKey(target.key), live && stored);
  const artifact = stored ? (artifactQ.data ?? null) : null;
  const scopeKey = artifact !== null ? artifactScopeOf(artifact) : '';
  const scopedArtifact = artifact !== null && scopeKey !== '' ? artifact : null;
  if (live && stored && artifactQ.isPending) {
    return <DelayedArtifactFrame testId="artifact-loading" mode="panel" />;
  }
  if (scopedArtifact?.kind === 'page') {
    return (
      <PageArtifact
        scopeKey={scopeKey}
        fileName={scopedArtifact.fileName}
        openedVersionId={scopedArtifact.versionId}
      />
    );
  }
  return <FileArtifact target={target} artifact={scopedArtifact} />;
}
