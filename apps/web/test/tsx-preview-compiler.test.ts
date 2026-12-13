import { describe, expect, it } from 'vitest';
import { compileTsxToPreviewHtml, stripTypeScriptSyntax } from '../src/oar/tsx-preview-compiler.js';

describe('tsx-preview-compiler (Gate 4 parent-worker TSX compilation)', () => {
  it('strips TypeScript interfaces, type aliases, parameter annotations, and assertions', () => {
    const src = `
      import React, { useState } from 'react';
      interface CardProps { title: string; count?: number; }
      type Mode = 'light' | 'dark';
      export default function Demo({ title }: CardProps): JSX.Element {
        const [n, setN] = useState<number>(0);
        const label = (title as string) satisfies string;
        return <div className="card"><h1>{label}</h1><span>{n}</span></div>;
      }
    `;
    const stripped = stripTypeScriptSyntax(src);
    expect(stripped).not.toContain('interface CardProps');
    expect(stripped).not.toContain('type Mode');
    expect(stripped).not.toContain('import React');
    expect(stripped).not.toContain('as string');
    expect(stripped).not.toContain('satisfies string');
    expect(stripped).toContain('function Demo');
  });

  it('compiles a React TSX component into a CSP-hardened self-contained HTML document', () => {
    const src = `
      import { useState } from 'react';
      export default function Counter() {
        const [count, setCount] = useState<number>(3);
        return (
          <section data-testid="tsx-root">
            <h2>Counter</h2>
            <button onClick={() => setCount(count + 1)}>Count: {count}</button>
          </section>
        );
      }
    `;
    const result = compileTsxToPreviewHtml(src);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.html).toContain('<!doctype html>');
    expect(result.html).toContain('Content-Security-Policy');
    expect(result.html).toContain("default-src 'none'");
    expect(result.html).toContain('data-testid');
    expect(result.html).toContain('Counter');
  });

  it('compiles arrow-function default exports and JSX fragments', () => {
    const src = `
      const App = () => (
        <>
          <p id="hello">Hello TSX</p>
        </>
      );
      export default App;
    `;
    const result = compileTsxToPreviewHtml(src);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.html).toContain('Hello TSX');
  });

  it('returns an explicit error when TSX source has unclosed JSX or syntax errors', () => {
    const result = compileTsxToPreviewHtml(
      'export default function Broken() { return <div><span>; }',
    );
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.error.length).toBeGreaterThan(0);
  });

  it('returns an explicit error for empty TSX source', () => {
    const result = compileTsxToPreviewHtml('   \n  ');
    expect(result.ok).toBe(false);
  });
});
