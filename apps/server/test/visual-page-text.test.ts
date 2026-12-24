import { describe, expect, test } from 'vitest';
import {
  extractHtmlTitle,
  formatVisualPageText,
  visualPageText,
} from '../src/services/conversations/visual-page-text.js';

describe('visual-page-text service', () => {
  test('extracts HTML titles, decodes named and numeric entities, and rejects blank titles', () => {
    expect(extractHtmlTitle('<html><body>No title</body></html>')).toBeNull();
    expect(extractHtmlTitle('<title>   <span>  </span> </title>')).toBeNull();
    expect(
      extractHtmlTitle(
        '<title>A &amp; B &mdash; &#x41;&#X42;&#67; &#x0; &#0; &unknown; &nbsp; End</title>',
      ),
    ).toBe('A & B — ABC &#x0; &#0; &unknown; End');
  });

  test('extracts visible page text without script bodies and falls back when only script text exists', () => {
    const html = [
      '<html>',
      '<head><title>Ignored Title</title><style>.x { color: red; }</style></head>',
      '<body>',
      '<!-- hidden comment -->',
      '<script>const secret = "should-not-appear";</script>',
      '<h1>Hello &quot;World&quot;</h1>',
      '<p>First   line &ndash; &hellip;</p>',
      '<div>Second line</div>',
      '</body>',
      '</html>',
    ].join('');

    expect(visualPageText(html)).toBe('Hello "World"\nFirst line – ...\nSecond line');

    const scriptOnlyHtml =
      '<html><head><title>SPA</title><style>body{}</style></head><body><!-- c --><script>window.__APP__="Boot";</script></body></html>';
    expect(visualPageText(scriptOnlyHtml)).toBe('window.__APP__="Boot";');
  });

  test('formats visual page text across title+body, title-only, and body-only documents', () => {
    expect(formatVisualPageText('<title>Docs</title><p>Body text</p>')).toBe(
      'Title: Docs\n\nBody text',
    );
    expect(formatVisualPageText('<title>Only Title</title><div>   </div>')).toBe(
      'Title: Only Title',
    );
    expect(formatVisualPageText('<p>Only Body</p>')).toBe('Only Body');
  });
});
