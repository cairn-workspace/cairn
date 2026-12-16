import { cn } from 'cn';
import { ImageOff } from 'lucide-react';
import { useState } from 'react';
import { mediaFileProblem, type WorkspaceFileNotice } from '../api/workspace-file.js';
import { FILE_NOTICE } from '../board/artifact/viewers/file-notice.js';
import { Button } from '../components/ui/button.js';
import { useDelayedLoading } from '../hooks/use-delayed-loading.js';
import { useI18n } from '../i18n/provider.js';
import { truncateMiddle } from '../lib/truncate-middle.js';

/** A picture or video in a conversation, at its own size up to the reading column. */
export const MEDIA_FRAME =
  'block max-h-[min(28rem,60dvh)] max-w-full rounded-(--radius-tile) shadow-(--e1) bg-(--surface-1)';
/** Where a picture will stand before it has drawn, and where one that cannot draw says so: a screen's shape (V37). */
const PLACE =
  'flex aspect-[16/10] w-96 max-w-full rounded-(--radius-tile) shadow-(--e1) bg-(--surface-1)';
const NAME_MAX = 40;

type State = 'loading' | 'ready' | 'broken';

/**
 * A picture a conversation shows in place, an attached one or a runner file a reply writes as a Markdown image: it
 * holds a screen-shaped place while its bytes arrive (blank, then a skeleton after 200 ms, A4), draws at its own size
 * once they have, and, when it cannot draw, says why in that same place. A click opens it in the media overlay (C58).
 */
export function ChatImage({
  src,
  alt,
  name,
  onOpen,
  testId,
  workspaceFile,
}: {
  src: string;
  alt: string;
  /** The file's name or path, said when the picture cannot draw. */
  name: string;
  onOpen: (() => void) | undefined;
  testId: string;
  workspaceFile?: string;
}) {
  const { t } = useI18n();
  const [state, setState] = useState<State>('loading');
  const [problem, setProblem] = useState<WorkspaceFileNotice | null>(null);
  const waiting = useDelayedLoading(state === 'loading');
  const imgSrc = src.startsWith('/api/attachments/') && !src.includes('?') ? `${src}?w=960` : src;
  const fail = () => {
    setState('broken');
    void mediaFileProblem(src).then(setProblem);
  };
  return (
    <span
      data-testid={testId}
      data-state={state}
      data-workspace-file={workspaceFile}
      className="inline-block max-w-full align-top"
    >
      <Button
        variant="ghost"
        aria-label={t('打开 {name}', { name: alt })}
        disabled={onOpen === undefined}
        onClick={onOpen}
        className="relative block h-auto max-w-full cursor-zoom-in rounded-(--radius-tile) p-0 whitespace-normal hover:bg-transparent disabled:cursor-default disabled:opacity-100 dark:hover:bg-transparent"
      >
        {state !== 'broken' && (
          <img
            src={imgSrc}
            alt={alt}
            loading="lazy"
            decoding="async"
            onLoad={() => setState('ready')}
            onError={fail}
            className={cn(
              MEDIA_FRAME,
              '[-webkit-user-drag:none]',
              state === 'loading' && 'absolute inset-0 size-full opacity-0',
            )}
          />
        )}
        {state === 'loading' && (
          <span aria-hidden className={cn(PLACE, waiting && 'animate-pulse')} />
        )}
        {state === 'broken' && (
          <span
            className={cn(
              PLACE,
              'flex-col items-center justify-center gap-2 px-4 text-center font-normal',
            )}
          >
            <ImageOff aria-hidden className="size-5 text-content-secondary" strokeWidth={1.75} />
            <span title={name} className="max-w-full truncate text-ui text-foreground">
              {truncateMiddle(name, NAME_MAX)}
            </span>
            <span className="min-h-4.5 text-caption text-content-secondary">
              {problem === null ? '' : t(FILE_NOTICE[problem])}
            </span>
          </span>
        )}
      </Button>
    </span>
  );
}
