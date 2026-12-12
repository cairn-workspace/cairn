import { useQueryClient } from '@tanstack/react-query';
import { cn } from 'cn';
import { createContext, type ReactNode, useContext } from 'react';
import {
  type WorkspaceFileSource,
  workspaceFileKey,
  workspaceFileRawUrl,
} from '../api/workspace-file.js';
import { fileBytesQueryKey } from '../board/artifact/viewers/use-file-bytes.js';
import { fileTextQueryKey } from '../board/file-data.js';
import { OpenFileContext } from '../board/file-pane.js';
import { Button } from '../components/ui/button.js';
import { ChatImage } from './chat-image.js';

export const WorkspaceFileConversationContext = createContext<string | null>(null);
export const WorkspaceFileSourceContext = createContext<
  (WorkspaceFileSource & { mentions: ReadonlySet<string> }) | null
>(null);

const INLINE_LINK_CLS =
  'inline h-auto min-w-0 shrink cursor-pointer rounded-(--radius-tile) border-0 p-0 text-start whitespace-normal [font:inherit] [overflow-wrap:anywhere]';

/**
 * Opens a file a reply names, read from the runner that wrote it: a document in the file panel, an image, video or
 * audio file in the media lightbox (C57, C58). Every opening reads the file again. Undefined where nothing can open it.
 */
function useOpenWorkspaceFile(source: WorkspaceFileSource, path: string): (() => void) | undefined {
  const openFile = useContext(OpenFileContext);
  const qc = useQueryClient();
  if (openFile === undefined) return undefined;
  const key = workspaceFileKey(source, path);
  return () => {
    void qc.resetQueries({ queryKey: fileTextQueryKey(key) });
    void qc.resetQueries({
      queryKey: fileBytesQueryKey(workspaceFileRawUrl({ ...source, path })),
    });
    openFile({ name: path, key });
  };
}

export function WorkspaceFileLink({
  source,
  path,
  skin,
  children,
}: {
  source: WorkspaceFileSource;
  path: string;
  skin: string;
  children: ReactNode;
}) {
  const open = useOpenWorkspaceFile(source, path);
  if (open === undefined) return <>{children}</>;
  return (
    <Button
      type="button"
      variant="link"
      size={null}
      data-testid="message-file-link"
      data-workspace-file={path}
      className={cn(INLINE_LINK_CLS, skin)}
      onClick={open}
    >
      {children}
    </Button>
  );
}

/** A runner picture a reply writes as a Markdown image (s147): drawn in place from the runner, opened in the overlay. */
export function WorkspaceFileImage({
  source,
  path,
  alt,
}: {
  source: WorkspaceFileSource;
  path: string;
  alt: string;
}) {
  const open = useOpenWorkspaceFile(source, path);
  return (
    <ChatImage
      src={workspaceFileRawUrl({ ...source, path })}
      alt={alt}
      name={path}
      onOpen={open}
      testId="message-file-image"
      workspaceFile={path}
    />
  );
}
