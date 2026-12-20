import { useCallback, useEffect, useRef, useState } from 'react';
import { Textarea } from '../../../components/ui/textarea.js';
import { type DiagramProblem, LiveDiagramView } from '../../../detail/mermaid-block.js';
import { useI18n } from '../../../i18n/provider.js';
import type { EditSession } from '../edit-session.js';
import type { Zoom } from './zoom.js';

const PROBLEM_NOTICE: Record<DiagramProblem['failure'], string> = {
  unsupported: '暂不支持这种图表，改好之前不会保存',
  syntax: '图表语法有误，改好之前不会保存',
  limit: '图表太大，改好之前不会保存',
  load: '图表未能加载，改好之前不会保存',
};

export function DiagramEditor({
  text,
  session,
  zoom,
  onFitScale,
  onZoomChange,
  onDrawn,
  onDraft,
}: {
  text: string;
  session: EditSession;
  zoom: Zoom;
  onFitScale: (scale: number) => void;
  onZoomChange: (next: Zoom) => void;
  onDrawn: (diagram: HTMLElement | null) => void;
  onDraft: (draft: string | null) => void;
}) {
  const { t } = useI18n();
  const [draft, setDraft] = useState(text);
  const [problem, setProblem] = useState<DiagramProblem | null>(null);
  const good = useRef(text);
  useEffect(() => {
    session.attach(() => good.current);
    return () => session.flush();
  }, [session]);
  useEffect(() => {
    onDraft(draft);
  }, [draft, onDraft]);
  useEffect(() => () => onDraft(null), [onDraft]);
  const drew = useCallback(
    (source: string) => {
      if (source === good.current) return;
      good.current = source;
      session.changed();
    },
    [session],
  );
  return (
    <div className="@container flex min-h-0 flex-1">
      <div className="flex min-h-0 flex-1 flex-col @min-[720px]:flex-row-reverse">
        <div className="flex min-h-0 flex-1 flex-col">
          <LiveDiagramView
            text={draft}
            onGood={drew}
            onProblem={setProblem}
            zoom={zoom}
            onFitScale={onFitScale}
            onZoomChange={onZoomChange}
            onDrawn={onDrawn}
          />
        </div>
        <div className="flex h-[45%] min-h-40 flex-none flex-col border-t border-border @min-[720px]:h-auto @min-[720px]:w-[min(44%,520px)] @min-[720px]:border-t-0 @min-[720px]:border-r">
          <Textarea
            data-testid="diagram-editor-source"
            aria-label={t('图表源码')}
            aria-invalid={problem !== null || undefined}
            spellCheck={false}
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            className="field-sizing-fixed min-h-0 flex-1 resize-none rounded-none border-0 bg-transparent px-4 py-3 font-mono text-code leading-6 shadow-none outline-hidden focus-visible:border-0 focus-visible:ring-0 aria-invalid:ring-0 md:text-code dark:bg-transparent"
          />
          {problem !== null && (
            <p
              data-testid="diagram-editor-problem"
              role="status"
              className="m-0 flex flex-none flex-col gap-0.5 border-t border-border bg-(--surface-1) px-4 py-2 text-ui text-content-secondary"
            >
              <span>
                {problem.line === null
                  ? t(PROBLEM_NOTICE[problem.failure])
                  : t('第 {line} 行：{notice}', {
                      line: problem.line,
                      notice: t(PROBLEM_NOTICE[problem.failure]),
                    })}
              </span>
              {problem.detail !== null && (
                <span className="truncate font-mono text-code">{problem.detail}</span>
              )}
            </p>
          )}
        </div>
      </div>
    </div>
  );
}
