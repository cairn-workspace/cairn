import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { QuickReplies } from '../src/coordinator/quick-replies.js';
import { MessageScroller, MessageScrollerProvider } from '../src/components/ui/message-scroller.js';
import { I18nProvider } from '../src/i18n/provider.js';

test('a suggested-reply chip carries its full text as its title so an ellipsised chip can be read on hover', () => {
  const long = '先给我一份具体的执行计划，列清楚每个步骤要改动的文件、对应的验证方法和可能的风险';
  const html = renderToStaticMarkup(
    createElement(I18nProvider, {
      initialLocale: 'zh',
      children: createElement(MessageScrollerProvider, {
        children: createElement(MessageScroller, {
          children: createElement(QuickReplies, {
            replies: [long, '在 Cairn 开任务让 Mac 支持 browser_*'],
            hidden: false,
            onSend: () => {},
            onPreview: () => {},
          }),
        }),
      }),
    }),
  );
  expect(html).toContain(`title="${long}"`);
  expect(html).toContain('title="在 Cairn 开任务让 Mac 支持 browser_*"');
});
