import { cn } from 'cn';
import { Search } from 'lucide-react';
import type { ComponentProps, ReactNode } from 'react';
import { Input } from './input.js';

// The one search and filter field (V41, Rex's, plan D4): the --search-field tint with no edge, the glyph in ink and the
// placeholder in ink-2. On its own it is a pill, a single-line control. As the head of a floating panel (⌘K, a filter
// picker, the icon picker, the folder picker), 4px in from the panel's 12px corner, it takes the 8px control radius so
// the two corners stay concentric (V33), and it draws no focus ring: the panel opens on it, so the caret is the focus.
const FIELD_CLS =
  'flex flex-none items-center gap-2 bg-search-field pr-3 pl-2.5 text-content-secondary pointer-coarse:h-11';

const FREE_FIELD_CLS = 'rounded-full';

const HEAD_FIELD_CLS = 'rounded-(--radius-control)';

export const SEARCH_INPUT_CLS =
  'h-full pointer-coarse:h-full min-w-0 flex-1 -ml-0.5 rounded-none border-0 bg-transparent py-0 pr-0 pl-0.5 text-ui text-foreground shadow-none outline-hidden placeholder:text-content-secondary focus-visible:border-0 focus-visible:ring-0 md:text-ui dark:bg-transparent';

export interface SearchFieldProps extends ComponentProps<'div'> {
  /** The head of a floating panel, 4px in from its corner. */
  head?: boolean;
  /** 28px in a nav column; 32px (the default) beside buttons and in panels. */
  size?: 'sm' | 'md';
  /** Chips before the input (⌘K's filters). */
  leading?: ReactNode;
  /** A count or a clear button after the input. */
  trailing?: ReactNode;
  /** Kept for the keyboard and screen readers but not drawn: a picker's filter before anything is typed. `fine` still
   *  draws it for a coarse pointer, which has no keys to type into a hidden field. Plain `sr-only` would lose to the
   *  field's own height and padding, which Tailwind emits after it. */
  concealed?: 'always' | 'fine';
}

const CONCEALED_CLS = { always: 'sr-only!', fine: 'not-pointer-coarse:sr-only' } as const;

export function SearchField({
  head = false,
  size = 'md',
  leading,
  trailing,
  concealed,
  className,
  children,
  onPointerDown,
  ...props
}: SearchFieldProps) {
  return (
    <div
      data-slot="search-field"
      data-reload-safe=""
      data-head={head ? '' : undefined}
      onPointerDown={(event) => {
        onPointerDown?.(event);
        if (event.defaultPrevented || event.button !== 0) return;
        const target = event.target;
        if (
          !(target instanceof Element) ||
          target.closest('input, button, a, [role="button"]') !== null
        ) {
          return;
        }
        if (event.pointerType === 'mouse') event.preventDefault();
        event.currentTarget
          .querySelector<HTMLInputElement>('input:not(:disabled)')
          ?.focus({ preventScroll: true });
      }}
      className={cn(
        FIELD_CLS,
        size === 'sm' ? 'h-7' : 'h-8',
        head ? HEAD_FIELD_CLS : FREE_FIELD_CLS,
        concealed && CONCEALED_CLS[concealed],
        className,
      )}
      {...props}
    >
      <Search aria-hidden className="size-4 flex-none text-foreground" strokeWidth={1.75} />
      {leading}
      {children}
      {trailing}
    </div>
  );
}

/** The input inside a SearchField. A library input (Combobox.Input) takes `SEARCH_INPUT_CLS` instead. */
export function SearchInput({ className, ...props }: ComponentProps<typeof Input>) {
  return <Input autoComplete="off" className={cn(SEARCH_INPUT_CLS, className)} {...props} />;
}
