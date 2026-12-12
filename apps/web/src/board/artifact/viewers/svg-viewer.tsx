// SPDX-License-Identifier: Apache-2.0. Modified by Cairn from nexu-io/open-design@07258801 apps/web/src/components/FileViewer.tsx
import { CodeWithLines } from './code-with-lines.js';
import { ImageViewer } from './image-viewer.js';
import type { ViewMode } from './view-mode.js';

export function SvgViewer({
  name,
  src,
  mode,
  source,
  onDownload,
}: {
  name: string;
  src: string;
  mode: ViewMode;
  source: string;
  onDownload: () => void;
}) {
  if (mode === 'source') return <CodeWithLines text={source} lang="xml" />;
  return <ImageViewer name={name} src={src} onDownload={onDownload} />;
}
