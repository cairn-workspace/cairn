import { useCallback, useRef } from 'react';
import { MediaGalleryScope } from '../board/artifact/media-gallery.js';
import { mediaKindOf } from '../board/file-pane.js';
import { FileTile } from '../board/file-tile.js';
import type { AttachmentToken } from '../overlay/attachment-paste.js';

export function SentAttachments({ files }: { files: AttachmentToken[] }) {
  const filesRef = useRef(files);
  filesRef.current = files;
  const getItems = useCallback(
    () => filesRef.current.filter((file) => mediaKindOf(file) !== null),
    [],
  );
  return (
    <MediaGalleryScope mode="fallback" getItems={getItems}>
      <div
        data-testid="chief-sent-attachments"
        className="flex max-w-full flex-wrap justify-end gap-2"
      >
        {files.map((file, index) => (
          <FileTile key={`${file.key}#${index}`} testId="chief-sent-attachment" file={file} />
        ))}
      </div>
    </MediaGalleryScope>
  );
}
