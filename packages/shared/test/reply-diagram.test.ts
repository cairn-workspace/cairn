import { describe, expect, test } from 'vitest';
import {
  diagramSource,
  mermaidFencesOf,
  replyDiagramFileName,
} from '../src/protocol/reply-diagram.js';

describe('diagramSource', () => {
  test('normalizes CRLF, trims blank edge lines, and removes common indentation', () => {
    const raw = '\r\n  \r\n    flowchart TD\r\n      A --> B\r\n  \r\n';
    expect(diagramSource(raw)).toBe('flowchart TD\n  A --> B');
  });

  test('returns empty string for whitespace-only input', () => {
    expect(diagramSource('  \n\t\n')).toBe('');
  });
});

describe('mermaidFencesOf', () => {
  test('extracts mermaid fences with backticks and tildes and ignores other languages', () => {
    const md = [
      '```ts',
      'const x = 1;',
      '```',
      '```mermaid title=flow',
      '  flowchart LR',
      '    A --> B',
      '```',
      '~~~mermaid',
      'sequenceDiagram',
      '  A->>B: hi',
      '~~~',
    ].join('\n');
    expect(mermaidFencesOf(md)).toEqual([
      'flowchart LR\n  A --> B',
      'sequenceDiagram\n  A->>B: hi',
    ]);
  });

  test('ignores inline backticks in opening info and empty mermaid fences', () => {
    expect(mermaidFencesOf(['```mermaid`not-a-fence', 'A --> B'].join('\n'))).toEqual([]);
    expect(mermaidFencesOf(['```mermaid', '   ', '```'].join('\n'))).toEqual([]);
  });

  test('respects fence length, closing info string, and unclosed trailing fences', () => {
    const md = [
      '````mermaid',
      'flowchart TD',
      '```',
      '``` extra',
      '  A --> B',
      '````',
      '```mermaid',
      'graph TD',
      '  X --> Y',
    ].join('\n');
    expect(mermaidFencesOf(md)).toEqual([
      'flowchart TD\n```\n``` extra\n  A --> B',
      'graph TD\n  X --> Y',
    ]);
  });
});

describe('replyDiagramFileName', () => {
  test('hashes normalized diagram source into a deterministic 8-hex .mmd filename', () => {
    const a = replyDiagramFileName('  flowchart TD\r\n    A --> B\n');
    const b = replyDiagramFileName('flowchart TD\n  A --> B');
    const c = replyDiagramFileName('flowchart LR\n  A --> B');
    expect(a).toMatch(/^diagram-[0-9a-f]{8}\.mmd$/);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });
});
