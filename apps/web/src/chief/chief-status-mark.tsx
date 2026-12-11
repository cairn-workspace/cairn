import type { ProjectIcon } from '@cairn/shared';
import { cn } from 'cn';
import { useSyncExternalStore } from 'react';
import { PROJECT_ICON_COMPONENTS } from '../board/project-icon-map.js';
import { BrandGlyph } from '../components/brand-glyph.js';
import { useOptionalChiefRoot } from './chief-root.js';
import { useQuestionPending } from './question-pending.js';
import { chatMarkView, isActiveMark, statusMarkView } from './status-mark.js';

const COORDINATOR_ICON_STORAGE_KEY = 'cairn.coordinator-icon';
const coordinatorIconListeners = new Set<() => void>();

function readStoredCoordinatorIcon(): ProjectIcon | null {
  try {
    if (typeof window === 'undefined') return null;
    const raw = window.localStorage.getItem(COORDINATOR_ICON_STORAGE_KEY);
    if (raw && Object.hasOwn(PROJECT_ICON_COMPONENTS, raw)) {
      return raw as ProjectIcon;
    }
  } catch (error) {
    console.debug('cairn: coordinator icon storage unavailable', error);
  }
  return null;
}

let currentCoordinatorIcon: ProjectIcon | null | undefined;

function getCoordinatorIconSnapshot(): ProjectIcon | null {
  if (currentCoordinatorIcon === undefined) {
    currentCoordinatorIcon = readStoredCoordinatorIcon();
  }
  return currentCoordinatorIcon;
}

function subscribeCoordinatorIcon(listener: () => void): () => void {
  coordinatorIconListeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (event.key !== null && event.key !== COORDINATOR_ICON_STORAGE_KEY) return;
    const next = readStoredCoordinatorIcon();
    if (currentCoordinatorIcon === next) return;
    currentCoordinatorIcon = next;
    listener();
  };
  if (typeof window !== 'undefined') {
    window.addEventListener('storage', onStorage);
  }
  return () => {
    coordinatorIconListeners.delete(listener);
    if (typeof window !== 'undefined') {
      window.removeEventListener('storage', onStorage);
    }
  };
}

export function useCoordinatorIcon(): ProjectIcon | null {
  return useSyncExternalStore(subscribeCoordinatorIcon, getCoordinatorIconSnapshot, () => null);
}

export function setCoordinatorIcon(next: ProjectIcon | null): void {
  const valid = next && Object.hasOwn(PROJECT_ICON_COMPONENTS, next) ? next : null;
  currentCoordinatorIcon = valid;
  try {
    if (typeof window !== 'undefined') {
      if (valid === null) window.localStorage.removeItem(COORDINATOR_ICON_STORAGE_KEY);
      else window.localStorage.setItem(COORDINATOR_ICON_STORAGE_KEY, valid);
    }
  } catch (error) {
    console.debug('cairn: coordinator icon storage unavailable', error);
  }
  for (const listener of coordinatorIconListeners) listener();
}

// The Coordinator's spiral, carrying its state. `inChat` is the glyph in the conversation's own header: a failed turn
// reads idle there, its marker in the chat being the one failure notice; elsewhere (the sidebar row) it shows the X.
export function CoordinatorGlyph({
  className = 'size-5',
  inChat = false,
}: {
  className?: string;
  inChat?: boolean;
}) {
  const root = useOptionalChiefRoot();
  const questionPending = useQuestionPending();
  const customIcon = useCoordinatorIcon();
  const markView = inChat ? chatMarkView : statusMarkView;
  const id =
    root == null ? 'idle' : markView({ chief: root.surface.chiefData, questionPending }).id;
  if (id === 'error')
    return (
      <svg aria-hidden="true" viewBox="0 0 16 16" className={className} data-chief-mark={id}>
        <path
          d="M4.2 4.2 11.8 11.8M11.8 4.2 4.2 11.8"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
        />
      </svg>
    );
  if (customIcon !== null) {
    const CustomComp = PROJECT_ICON_COMPONENTS[customIcon];
    return (
      <span
        className={cn('relative inline-grid flex-none place-items-center', className)}
        data-chief-mark={id}
        data-coordinator-icon={customIcon}
      >
        <CustomComp className={cn('size-full', id === 'offline' && 'opacity-55')} />
      </span>
    );
  }
  return (
    <span className={cn('relative inline-grid flex-none', className)} data-chief-mark={id}>
      <BrandGlyph
        busy={isActiveMark(id)}
        className={cn('size-full', id === 'offline' && 'opacity-55')}
      />
    </span>
  );
}
