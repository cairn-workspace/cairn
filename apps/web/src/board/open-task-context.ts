import { createContext, type MouseEvent, useContext } from 'react';

export type OpenTaskHandler = (todoId: string) => void;

/**
 * Set by the Coordinator home so task mentions and trunk rows open the
 * right-hand tasks pane instead of navigating away from the chat.
 */
export const OpenTaskContext = createContext<OpenTaskHandler | null>(null);

export type OpenSwarmBoardHandler = (todoId: string) => void;

export const OpenSwarmBoardContext = createContext<OpenSwarmBoardHandler | null>(null);

export function useOpenSwarmBoard(): OpenSwarmBoardHandler | null {
  return useContext(OpenSwarmBoardContext);
}

/** Intercepts plain left-clicks only; other surfaces keep the thread link. */
export function useOpenTaskClick(todoId: string): (event: MouseEvent<HTMLAnchorElement>) => void {
  const openTask = useContext(OpenTaskContext);
  return (event) => {
    if (
      openTask === null ||
      event.defaultPrevented ||
      event.button !== 0 ||
      event.metaKey ||
      event.ctrlKey ||
      event.shiftKey ||
      event.altKey
    )
      return;
    event.preventDefault();
    openTask(todoId);
  };
}
