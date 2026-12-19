import { cn } from 'cn';
import { ChevronRight } from 'lucide-react';
import { type CSSProperties, createContext, type ReactNode, useContext } from 'react';
import { createPortal } from 'react-dom';

export const DISPLAY_STYLE: CSSProperties = {
  fontFamily: 'var(--font-display)',
  fontSize: 44,
  lineHeight: 1.05,
  letterSpacing: '-0.02em',
};

export interface IsolatedSpecimen {
  id: string;
  target: HTMLElement | null;
}

export const OnlySpecimen = createContext<IsolatedSpecimen | null>(null);

export function useOnlySpecimen(): IsolatedSpecimen | null {
  return useContext(OnlySpecimen);
}

export function Section({
  id,
  title,
  lede,
  children,
}: {
  id: string;
  title: string;
  lede: string;
  children: ReactNode;
}) {
  return (
    <section id={id} data-gallery-section="" className="scroll-mt-4 pt-16">
      <h2 className="m-0 font-heading text-title font-title text-foreground">{title}</h2>
      <p className="mt-1.5 mb-6 max-w-160 text-ui text-content-secondary">{lede}</p>
      <div className="flex flex-col gap-5">{children}</div>
    </section>
  );
}

export function GroupTitle({ id, title, lede }: { id: string; title: string; lede: string }) {
  return (
    <header id={id} className="scroll-mt-4 border-b border-border pt-24 pb-5">
      <h1 className="m-0 font-semibold text-foreground" style={DISPLAY_STYLE}>
        {title}
      </h1>
      <p className="mt-2 mb-0 max-w-140 text-body text-content-secondary">{lede}</p>
    </header>
  );
}

export function Specimen({
  id,
  title,
  note,
  code,
  stage = 'card',
  className,
  children,
}: {
  id: string;
  title: string;
  note?: string;
  code?: string;
  stage?: 'card' | 'canvas' | 'sheet';
  className?: string;
  children: ReactNode;
}) {
  const only = useOnlySpecimen();
  if (only != null && (only.id !== id || only.target == null)) return null;
  const figure = (
    <figure
      data-specimen={id}
      className="isolate m-0 overflow-hidden rounded-(--radius-card) bg-card shadow-(--e1)"
    >
      <figcaption className="flex items-baseline gap-3 border-b border-border px-5 py-3">
        <span className="flex-none text-ui font-semibold whitespace-nowrap text-foreground">
          {title}
        </span>
        {note != null && <span className="text-ui text-content-secondary">{note}</span>}
      </figcaption>
      <div
        className={cn(
          'flex flex-wrap items-stretch gap-x-8 gap-y-6 px-6 py-7',
          stage === 'canvas' && 'bg-canvas',
          stage === 'sheet' && 'bg-background',
          className,
        )}
      >
        <OnlySpecimen.Provider value={null}>{children}</OnlySpecimen.Provider>
      </div>
      {code != null && (
        <details className="group border-t border-border">
          <summary className="flex cursor-pointer list-none items-center gap-1.5 px-5 py-2.5 text-ui text-content-secondary select-none hover:text-content-secondary">
            <ChevronRight
              width={12}
              height={12}
              className="transition-transform duration-(--dur-fast) group-open:rotate-90"
            />
            Code
          </summary>
          <pre className="m-0 overflow-x-auto bg-canvas px-5 py-4 font-mono text-code leading-5 text-content-secondary">
            <code>{code.trim()}</code>
          </pre>
        </details>
      )}
    </figure>
  );
  return only?.target == null ? figure : createPortal(figure, only.target);
}

export function Cell({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex max-w-full min-w-0 flex-col items-start gap-2">
      <div className="flex max-w-full min-h-8 min-w-0 flex-1 flex-wrap items-center gap-2">
        {children}
      </div>
      <span className="text-caption text-content-secondary">{label}</span>
    </div>
  );
}

export function Labeled({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex w-full min-w-0 flex-col gap-2">
      {children}
      <span className="text-caption text-content-secondary">{label}</span>
    </div>
  );
}
