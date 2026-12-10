import { createCn } from 'cn/config';

export const cn = createCn({
  extend: {
    classGroups: {
      'font-size': [
        {
          text: [
            'greeting',
            'title',
            'body',
            'reply',
            'ui',
            'code',
            'caption',
            'code-block',
            'code-lang',
          ],
        },
      ],
    },
  },
});
