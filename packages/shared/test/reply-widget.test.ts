import { describe, expect, it } from 'vitest';
import { splitReplyWidgets, widgetsAsTitles } from '../src/protocol/reply-widget.js';

const WIDGET = '```widget 一天的行程\n<style>p{margin:0}</style>\n<p>09:00</p>\n```';

describe('reply widgets', () => {
  it('stands between the words around it', () => {
    expect(splitReplyWidgets(`前\n\n${WIDGET}\n\n后`)).toEqual([
      { text: '前\n\n' },
      { title: '一天的行程', html: '<style>p{margin:0}</style>\n<p>09:00</p>', closed: true },
      { text: '\n\n后' },
    ]);
  });

  it('knows a widget that is still being written', () => {
    expect(splitReplyWidgets('```widget 图\n<p>09')).toEqual([
      { title: '图', html: '<p>09', closed: false },
    ]);
    expect(splitReplyWidgets('```widget\n<p>1</p>\n``')).toMatchObject([{ closed: false }]);
  });

  it('leaves other code alone', () => {
    const code = '```html\n<p>1</p>\n```\n\n```widgets\nx\n```';
    expect(splitReplyWidgets(code)).toEqual([{ text: code }]);
  });

  it('becomes its title where HTML cannot be shown', () => {
    expect(widgetsAsTitles(`前\n${WIDGET}\n后`)).toBe('前\n[一天的行程]\n后');
    expect(widgetsAsTitles('```widget\n<p>1</p>\n```')).toBe('');
  });
});
