// SPDX-License-Identifier: Apache-2.0. Modified by Cairn from nexu-io/open-design@07258801 apps/web/src/components/FileViewer.tsx
import { Fragment, useState } from 'react';
import { SegmentedTabs } from '../../../components/segmented.js';
import { Separator } from '../../../components/ui/separator.js';
import { useI18n } from '../../../i18n/provider.js';
import { humanSize } from './binary-viewer.js';
import type { DocumentPreview, DocumentPreviewKind } from './file-kind.js';

const KIND_LABEL: Record<DocumentPreviewKind, string> = {
  document: '文稿',
  presentation: '演示文稿',
  spreadsheet: '表格',
};

export function DocumentPreviewViewer({
  preview,
  size,
}: {
  preview: DocumentPreview;
  size: number | undefined;
}) {
  const { t } = useI18n();
  const meta = t(KIND_LABEL[preview.kind]);
  const [picked, setPicked] = useState(0);
  const sheets = preview.kind === 'spreadsheet' && preview.sections.length > 1;
  const sheet = Math.min(picked, preview.sections.length - 1);
  const sections = sheets ? preview.sections.slice(sheet, sheet + 1) : preview.sections;
  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto px-2 pt-2 pb-4">
        <article
          data-testid="file-preview-document"
          className="mx-auto flex w-full max-w-chat min-w-0 flex-col gap-4 px-3 py-2 text-foreground [overflow-wrap:anywhere]"
        >
          <header className="flex flex-col gap-1">
            <p className="m-0 text-meta text-content-tertiary tabular-nums">
              {size === undefined ? meta : `${meta} · ${humanSize(size)}`}
            </p>
            <h2 className="m-0 font-heading text-heading font-title">{preview.title}</h2>
          </header>
          {sections.map((section, index) => (
            <Fragment key={`${section.title}-${index}`}>
              <Separator />
              <section className="flex flex-col gap-2">
                <h3 className="m-0 text-meta font-medium text-content-secondary">
                  {section.title}
                </h3>
                {section.lines.map((line, lineIndex) => (
                  <p key={lineIndex} className="m-0 text-ui leading-6 whitespace-pre-wrap">
                    {line}
                  </p>
                ))}
              </section>
            </Fragment>
          ))}
        </article>
      </div>
      {sheets && (
        <div className="flex flex-none overflow-x-auto border-t border-border px-2 py-1">
          <SegmentedTabs
            quiet
            slide={false}
            label={t('工作表')}
            value={String(sheet)}
            onChange={(next) => setPicked(Number(next))}
            options={preview.sections.map((section, index) => ({
              value: String(index),
              label: section.title,
            }))}
          />
        </div>
      )}
    </div>
  );
}
