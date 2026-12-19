import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router';
import { describe, expect, test } from 'vitest';
import { QuestionReceipt } from '../src/coordinator/question-answered-line.js';
import { QuestionCard } from '../src/coordinator/question-card.js';
import type { ChiefQuestionItem } from '../src/coordinator/question-item.js';
import { I18nProvider } from '../src/i18n/provider.js';
import { stripHtmlTags } from './strip-html-tags.js';

function renderPage(children: ReactNode): string {
  return renderToStaticMarkup(
    createElement(QueryClientProvider, {
      client: new QueryClient(),
      children: createElement(MemoryRouter, {
        children: createElement(I18nProvider, { initialLocale: 'zh', children }),
      }),
    }),
  );
}

const THREE_QUESTIONS: ChiefQuestionItem['questions'] = [
  {
    header: '信息架构',
    question:
      '「设置 / 执行机」页面希望采用哪种信息架构与交互方式？（另外三套方案均已同步去掉底部重复的「当前主机版本」）',
    options: [
      { label: '方案 A：极简列表 + 点击进详情页', recommended: true },
      { label: '方案 B：分组卡片平铺' },
    ],
  },
  {
    header: '钥匙串解锁',
    question:
      '已核实 macOS 钥匙串自动解锁功能真实生效（仅在登录后锁屏恢复时走系统远程桌面认证）。你希望把它放在哪里管理？',
    options: [
      { label: '迁入「密钥与环境变量」独立分组', recommended: true },
      { label: '留在「执行机详情」系统权限区' },
    ],
  },
  {
    header: '别名处理',
    question:
      '底部出现的「Cairn 台湾直连」是早期本地配置遗留别名，且添加新地址时会自动截取域名生成或覆盖简称。接下来希望如何处理？',
    options: [
      { label: '彻底取消别名与重命名，只展示纯网址', recommended: true },
      { label: '保留手动别名，关闭自动截取域名' },
    ],
  },
];

describe('AskUser Scheme A layout regressions', () => {
  test('a multi-question 任务已结束 receipt prints 任务已结束 strictly once and collapses long prompts behind 查看原题', () => {
    const html = renderPage(
      createElement(QuestionReceipt, {
        item: {
          kind: 'question',
          id: 'ask-ended-3',
          requestId: 'ask-ended-3',
          status: 'cancelled',
          cancelReason: '任务已结束',
          questions: THREE_QUESTIONS,
          answers: null,
        },
      }),
    );
    const plain = stripHtmlTags(html);
    expect(plain.match(/任务已结束/g)).toHaveLength(1);
    expect(plain).toContain('3 个提问未作答');
    expect(html).toContain('data-testid="question-receipt-toggle"');
    expect(plain).toContain('查看原题');
    expect(plain).not.toContain('展开原题');
    expect(plain).not.toContain('macOS 钥匙串自动解锁功能真实生效');
  });

  test('a multi-question answered receipt merges all answers into one owner bubble prioritizing short headers', () => {
    const html = renderPage(
      createElement(QuestionReceipt, {
        item: {
          kind: 'question',
          id: 'ask-answered-3',
          requestId: 'ask-answered-3',
          status: 'answered',
          questions: THREE_QUESTIONS,
          answers: [
            { header: '信息架构', choices: ['方案 A：极简列表 + 点击进详情页'] },
            { header: '钥匙串解锁', choices: ['迁入「密钥与环境变量」独立分组'] },
            { header: '别名处理', choices: ['彻底取消别名与重命名，只展示纯网址'] },
          ],
        },
      }),
    );
    const plain = stripHtmlTags(html);
    expect(html.match(/data-slot="message-bubble"/g)).toHaveLength(1);
    expect(html.match(/data-side="owner"/g)).toHaveLength(1);
    expect(plain).toContain('已回答 3 个问题');
    expect(plain).toContain('信息架构');
    expect(plain).toContain('钥匙串解锁');
    expect(plain).toContain('别名处理');
    expect(plain).toContain('方案 A：极简列表 + 点击进详情页');
    expect(plain).toContain('迁入「密钥与环境变量」独立分组');
    expect(plain).toContain('彻底取消别名与重命名，只展示纯网址');
    expect(plain).toContain('查看原题');
    expect(plain).not.toContain('回答 ·');
  });

  test('when short headers are empty, single-line ellipsis flattens .chat-md-block to inline so truncation does not clip mid-word', () => {
    const html = renderPage(
      createElement(QuestionReceipt, {
        item: {
          kind: 'question',
          id: 'ask-empty-header',
          requestId: 'ask-empty-header',
          status: 'answered',
          questions: [
            {
              header: '',
              question: '这是一道没有短标题的较长中文提问用来验证单行省略不会硬裁切文字。',
              options: [{ label: '确认' }],
            },
          ],
          answers: [{ header: '', choices: ['确认'] }],
        },
      }),
    );
    expect(html).toContain('[&amp;_.chat-md-block]:inline');
  });

  test('a partially answered receipt keeps answered items in one bubble and prints 任务已结束 once in the footer note', () => {
    const html = renderPage(
      createElement(QuestionReceipt, {
        item: {
          kind: 'question',
          id: 'ask-partial-3',
          requestId: 'ask-partial-3',
          status: 'cancelled',
          cancelReason: '任务已结束',
          questions: THREE_QUESTIONS,
          answers: [
            { header: '信息架构', choices: ['方案 A：极简列表 + 点击进详情页'] },
            { header: '钥匙串解锁', choices: ['迁入「密钥与环境变量」独立分组'] },
          ],
        },
      }),
    );
    const plain = stripHtmlTags(html);
    expect(html.match(/data-slot="message-bubble"/g)).toHaveLength(1);
    expect(plain.match(/任务已结束/g)).toHaveLength(1);
    expect(plain).toContain('另有 1 题未作答');
    expect(html).toContain('data-testid="question-receipt-partial-toggle"');
  });

  test('a multi-question receipt closed by another message renders 因新消息关闭 with Ban icon, never 已在对话里回复', () => {
    const html = renderPage(
      createElement(QuestionReceipt, {
        item: {
          kind: 'question',
          id: 'ask-superseded-3',
          requestId: 'ask-superseded-3',
          status: 'cancelled',
          cancelKind: 'superseded_by_message',
          questions: THREE_QUESTIONS,
          answers: null,
        },
      }),
    );
    const plain = stripHtmlTags(html);
    expect(plain.match(/因新消息关闭/g)).toHaveLength(1);
    expect(plain).toContain('3 个提问未作答');
    expect(plain).toContain('查看原题');
    expect(plain).not.toContain('展开原题');
    expect(plain).not.toContain('已在对话里回复');
    expect(plain).not.toContain('已在对话中回复');
    expect(html).toContain('data-cancel-kind="superseded_by_message"');
    expect(html).toContain('lucide-ban');
    expect(html).not.toContain('lucide-circle-check');
  });

  test('a multi-question pending QuestionCard renders top step tabs and a single StepPager', () => {
    const html = renderPage(
      createElement(QuestionCard, {
        item: {
          kind: 'question',
          id: 'ask-pending-3',
          requestId: 'ask-pending-3',
          status: 'pending',
          questions: THREE_QUESTIONS,
          answers: null,
        },
        onAnswer: () => {},
        onCancel: () => {},
      }),
    );
    expect(html).toContain('data-testid="chief-question-steps"');
    expect(html).toContain('data-testid="chief-question-step-0"');
    expect(html).toContain('data-testid="chief-question-step-1"');
    expect(html).toContain('data-testid="chief-question-step-2"');
    expect(html.match(/data-testid="chief-question-pager"/g)).toHaveLength(1);
  });

  test('answered receipts render compact image thumbnails for both text+image and image-only answers', () => {
    const html = renderPage(
      createElement(QuestionReceipt, {
        item: {
          kind: 'question',
          id: 'ask-img-receipt-2',
          requestId: 'ask-img-receipt-2',
          status: 'answered',
          questions: [
            { header: '参考图', question: '哪版对比更好', options: [{ label: '版本 A' }] },
            { header: '补充截图', question: '附上移动端截图', options: [] },
          ],
          answers: [
            {
              header: '参考图',
              choices: ['版本 A'],
              attachments: ['![a.png](attachment:t1/a1.png)'],
            },
            {
              header: '补充截图',
              attachments: ['![mobile.png](attachment:t1/m1.png)'],
            },
          ],
        },
      }),
    );
    const plain = stripHtmlTags(html);
    expect(plain).toContain('已回答 2 个问题');
    expect(plain).toContain('版本 A');
    expect(plain).not.toContain('已跳过');
    expect(html.match(/data-testid="question-receipt-attachments"/g)).toHaveLength(2);
    expect(html).toContain('a.png');
    expect(html).toContain('mobile.png');
  });

  test('the original-question toggle reads and looks the same in the ended notice and in answered bubbles', () => {
    const items: ChiefQuestionItem[] = [
      {
        kind: 'question',
        id: 'ask-ended',
        requestId: 'ask-ended',
        status: 'cancelled',
        cancelReason: '任务已结束',
        questions: THREE_QUESTIONS,
        answers: null,
      },
      {
        kind: 'question',
        id: 'ask-answered',
        requestId: 'ask-answered',
        status: 'answered',
        questions: THREE_QUESTIONS,
        answers: THREE_QUESTIONS.map((q) => ({ header: q.header, choices: [q.options[0]?.label ?? ''] })),
      },
      {
        kind: 'question',
        id: 'ask-single',
        requestId: 'ask-single',
        status: 'answered',
        questions: [THREE_QUESTIONS[2]!],
        answers: [{ header: '别名处理', choices: ['彻底取消别名与重命名，只展示纯网址'] }],
      },
    ];
    const toggles = items.map((item) => {
      const html = renderPage(createElement(QuestionReceipt, { item }));
      const button = /<button[^>]*data-testid="question-receipt-toggle"[^>]*>([\s\S]*?)<\/button>/.exec(html);
      expect(button, item.requestId).not.toBeNull();
      const inner = button?.[1] ?? '';
      return {
        label: stripHtmlTags(inner).trim(),
        labelClass: /<span class="([^"]*)"/.exec(inner)?.[1] ?? '',
        chevron: inner.includes('lucide-chevron-down'),
      };
    });
    for (const toggle of toggles) {
      expect(toggle.label).toBe('查看原题');
      expect(toggle.labelClass).toContain('underline');
      expect(toggle.chevron).toBe(true);
    }
    expect(new Set(toggles.map((toggle) => toggle.labelClass)).size).toBe(1);
  });
});
